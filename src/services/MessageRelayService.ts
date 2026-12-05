import {
  AttachmentBuilder,
  Client,
  Collection,
  Colors,
  ComponentType,
  ContainerComponent,
  DiscordAPIError,
  MessageFlags,
  RESTJSONErrorCodes,
  type GuildMember,
  type Message as DiscordMessage,
  type MessageCreateOptions,
  type MessageEditOptions,
  type Snowflake,
} from "discord.js";
import type { Message, MessageSticker } from "models/message.model";
import type { NewMessage } from "repositories/message.repository";
import { getLogger } from "utils/logger";
import { Color } from "views/Color";
import { StaffThreadEmojis, StaffThreadView } from "views/StaffThreadView";
import type {
  UserToStaffMessage,
  StaffToUserMessage,
  RelayAttachment,
} from "../models/relayMessage";
import {
  UserThreadView,
  type UserThreadViewGuild,
  type UserThreadViewUser,
} from "views/UserThreadView";
import {
  downloadAttachments,
  uploadLimitBytes,
  extractComponentImages,
  extractImageURLsFromComponents,
} from "views/util";
import type { RuntimeConfig } from "models/runtimeConfig.model";
import type { BotEmojiRepository } from "repositories/botEmoji.repository";
import type { MessageVersion } from "models/messageVersion.model";
import { withSpan } from "../tracing";
import {
  classifyDiscordError,
  recordMessageEditDelete,
  recordMessageRelay,
  recordSnippetUsage,
  recordThreadClosed,
} from "utils/metrics";
import { getUndeliverableDMReason } from "utils/discordErrors";
import type { TranscriptRequest } from "./ImageTranscriptService";

interface Config {
  guildId: string;
}

export interface StaffMessageOptions {
  anonymous: boolean;
  plainText: boolean;
  snippet: boolean;
  snippetName?: string;
}

export const defaultStaffMessageOptions: StaffMessageOptions = {
  anonymous: false,
  plainText: false,
  snippet: false,
  snippetName: undefined,
};

export interface Attachment {
  id: Snowflake;
  name: string;
  size: number;
  url: string;
}

export interface MessageRelayServiceMessage {
  author: {
    tag: string;
  };
  content: string;
  attachments: Collection<Snowflake, Attachment>;
}

type EditStaffMessageResult =
  | { ok: true }
  | {
      ok: false;
      message: string;
    };

type DeleteStaffMessageResult =
  | { ok: true }
  | {
      ok: false;
      message: string;
    };

interface ConfigRepository {
  getConfig(guildId: string): Promise<RuntimeConfig>;
}

interface MessageRepository {
  saveMessage(msg: NewMessage): Promise<Message>;
  deleteMessage(messageId: string, deletedById: string): Promise<void>;
  getByThreadMessageId(messageId: string): Promise<Message | null>;
  getByUserDMMessageId(dmMessageId: string): Promise<Message | null>;
  saveNewMessageVersion(messageId: string, newContent: string): Promise<void>;
  getMessageVersions(messageId: string): Promise<MessageVersion[]>;
  getAdditionalMessageIds(messageId: string): Promise<string[]>;
  saveAdditionalMessageId(
    mainMessageId: string,
    additionalMessageId: string
  ): Promise<void>;
  setDmFailed(messageId: string, dmFailed: boolean): Promise<void>;
  updateStaffMessageContent(
    messageId: string,
    content: string,
    editedById: string
  ): Promise<void>;
}

interface ThreadRepository {
  closeThread(threadId: string, closedById: string): Promise<void>;
}

interface ToolbarService {
  relay(
    threadChannelId: string,
    content: MessageCreateOptions
  ): Promise<DiscordMessage>;
  reapplyIfBearer(
    threadChannelId: string,
    messageId: string,
    baseEditOptions: MessageEditOptions
  ): Promise<MessageEditOptions>;
  bumpToBottom(threadChannelId: string): Promise<void>;
}

interface ImageTranscripts {
  schedule(request: TranscriptRequest): void;
}

export class MessageRelayService {
  private config: Config;
  private client: Client;

  private configRepository: ConfigRepository;
  private threadRepository: ThreadRepository
  private messageRepository: MessageRepository;
  private emojiRepository: BotEmojiRepository;
  private toolbarService: ToolbarService;
  private imageTranscripts: ImageTranscripts | null;

  private logger = getLogger("MessageRelayService");

  constructor(
    config: Config,
    client: Client,
    configRepository: ConfigRepository,
    threadRepository: ThreadRepository,
    messageRepository: MessageRepository,
    emojiRepository: BotEmojiRepository,
    toolbarService: ToolbarService,
    imageTranscripts: ImageTranscripts | null = null
  ) {
    this.config = config;
    this.client = client;

    this.configRepository = configRepository;
    this.threadRepository = threadRepository;
    this.messageRepository = messageRepository;
    this.emojiRepository = emojiRepository;
    this.toolbarService = toolbarService;
    this.imageTranscripts = imageTranscripts;
  }

  // ---------------------------------------------------------------------------
  // User -> Staff

  async relayUserMessageToStaff(
    threadId: string,
    message: UserToStaffMessage
  ): Promise<boolean> {
    try {
      const result = await withSpan(
        "message.relay_to_staff",
        {
          "thread.id": threadId,
          "user.id": message.author.id,
          "message.forwarded": message.forwarded ?? false,
          "message.attachment_count": message.attachments.length,
        },
        async () => this._relayUserMessageToStaff(threadId, message)
      );
      recordMessageRelay("user_to_staff", "success");
      return result;
    } catch (err) {
      recordMessageRelay("user_to_staff", "failure", classifyDiscordError(err));
      throw err;
    }
  }

  private async _relayUserMessageToStaff(
    threadId: string,
    message: UserToStaffMessage
  ): Promise<boolean> {
    let threadChannel
    try {
      threadChannel = await this.client.channels.fetch(threadId);
    } catch (err) {
      if (err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.UnknownChannel) {
        this.logger.error(
          { threadId: threadId, error: err.message },
          "Unknown thread channel when relaying user message to staff, likely deleted. Marking as closed"
        );

        // Close channel in DB to prevent re-using this channel
        // Closed by bot user
        await this.threadRepository.closeThread(threadId, this.client.user?.id || "0");
        recordThreadClosed("system_missing_channel");

        // We want the user to receive the error message, so that they know staff
        // did not receive their message, and they may send it again.
        throw new Error(`Thread channel not found, marking thread as closed: ${threadId}`);
      }

      // Unrelated error
      throw err;
    }

    if (!threadChannel) {
      throw new Error(`Channel not found: ${threadId}`);
    }

    this.logger.debug(
      {
        threadId,
        channelType: threadChannel.type,
        isSendable: threadChannel.isSendable(),
        isThread: threadChannel.isThread(),
        ...(threadChannel.isThread() ? {
          archived: threadChannel.archived,
          locked: threadChannel.locked,
        } : {}),
      },
      "Thread channel fetched for relay"
    );

    // Intentionally do NOT gate on isSendable() here. isSendable() relies on
    // guild.members.me being cached for permission checks, which may not be
    // true right after a bot restart — causing a false-negative that silently
    // drops the message. The thread's existence and state (not locked/archived)
    // were already verified by validateThreadExists. If Discord rejects the send
    // (e.g. 403 Missing Permissions), the API error will propagate naturally.
    if (!threadChannel.isThread()) {
      throw new Error(`Channel is not a thread: ${threadId}`);
    }

    this.logger.debug(
      {
        user: message.author.username,
        content: message.content,
        attachments: message.attachments.length,
        stickers: message.stickers.length,
      },
      "Relaying user message to staff"
    );

    const emojis = await this.emojiRepository.getEmojiMap(StaffThreadEmojis);

    const msg = await StaffThreadView.userInitialReplyMessage(
      message,
      emojis,
      this.getUploadLimitBytes()
    );
    const relayedMsg = await this.toolbarService.relay(threadId, msg);

    // Save message to database
    await this.messageRepository.saveMessage({
      threadId: threadId,
      // Message in forum thread
      messageId: relayedMsg.id,
      isStaff: false,
      // Original User's DM message
      authorId: message.author.id,
      userDmMessageId: message.id,
      content: message.content,
      // Staff columns
      // Not a staff message, so no relayed message
      staffRelayedMessageId: null,
      isAnonymous: null,
      isPlainText: null,
      isSnippet: null,
      attachmentUrls: Array.from(
        message.attachments.values().map((a) => a.url)
      ),
      stickers: Array.from(
        message.stickers.values().map((s) => ({
          name: s.name,
          url: s.url,
        }))
      ),
    });

    // Only after the row is saved: the toolbar move that follows the
    // transcript re-renders this message from it.
    this.imageTranscripts?.schedule({
      threadId,
      relayedMessageId: relayedMsg.id,
      attachments: message.attachments,
    });

    // TODO: Blocked return false OR if more than 2 options, return an emoji
    return true;
  }

  // Max file size the bot can upload to the mail guild's threads
  private getUploadLimitBytes(): number {
    return uploadLimitBytes(
      this.client.guilds.cache.get(this.config.guildId)?.premiumTier
    );
  }

  async relayUserEditedMessageToStaff(
    threadId: string,
    message: UserToStaffMessage
  ): Promise<void> {
    try {
      await withSpan(
        "message.relay_edit_to_staff",
        {
          "thread.id": threadId,
          "user.id": message.author.id,
          "message.attachment_count": message.attachments.length,
        },
        async () => this._relayUserEditedMessageToStaff(threadId, message)
      );
      recordMessageEditDelete("user_edit", "success");
    } catch (err) {
      recordMessageEditDelete("user_edit", "failure");
      throw err;
    }
  }

  private async _relayUserEditedMessageToStaff(
    threadId: string,
    message: UserToStaffMessage
  ): Promise<void> {
    // Gets the thread message from user original DM message ID
    const threadMessage = await this.messageRepository.getByUserDMMessageId(
      message.id
    );

    if (!threadMessage) {
      this.logger.error(
        {
          threadId: threadId,
          messageId: message.id,
        },
        "Could not find relay message for user edited message"
      );

      return;
    }

    // The edited DM was relayed into a different (closed) thread than the
    // user's current open one -- closed threads aren't touched, and editing
    // the relay message through the open thread would fail anyway.
    if (threadMessage.threadId !== threadId) {
      this.logger.debug(
        {
          threadId: threadId,
          messageThreadId: threadMessage.threadId,
          messageId: message.id,
        },
        "Ignoring user edit for message in a different thread"
      );

      return;
    }

    // Discord also emits MessageUpdate when it attaches link embeds to a
    // DM, which isn't an actual edit by the user.
    if ((threadMessage.content ?? "") === (message.content ?? "")) {
      this.logger.debug(
        { messageId: message.id },
        "Ignoring user DM update with unchanged content (e.g. embed unfurl)"
      );

      return;
    }

    const threadChannel = await this.client.channels.fetch(threadId);
    if (!threadChannel) {
      throw new Error(`Channel not found: ${threadId}`);
    }

    if (!threadChannel.isSendable()) {
      throw new Error(`Cannot send to channel: ${threadId}`);
    }

    this.logger.debug(
      {
        user: message.author.username,
        content: message.content,
      },
      "Relaying user edited message to staff"
    );

    // Update the existing message in the thread (showing previous versions too)
    const emojis = await this.emojiRepository.getEmojiMap(StaffThreadEmojis);

    // Save the new message version
    await this.messageRepository.saveNewMessageVersion(
      threadMessage.messageId,
      message.content
    );

    const messageVersions = await this.messageRepository.getMessageVersions(
      threadMessage.messageId
    );

    this.logger.debug(
      {
        messageId: threadMessage.messageId,
        newContent: message.content,
        messageVersions,
      },
      "Relaying user edited message to staff"
    );

    const updatedComponents = StaffThreadView.userReplyComponents(
      message,
      [], // Ignore attachments, they're preserved already
      messageVersions,
      true,
      emojis
    );

    const editOptions = await this.toolbarService.reapplyIfBearer(
      threadId,
      threadMessage.messageId,
      {
        components: updatedComponents[0],
        // Preserve allowed mentions to none
        allowedMentions: { parse: [] },
        flags: MessageFlags.IsComponentsV2,
      }
    );

    await threadChannel.messages.edit(threadMessage.messageId, editOptions);

    if (updatedComponents.length === 1) {
      // Nothing more to do, no edit history components.
      // 2 components means it created a dedicated message for user edit history.
      return;
    }

    // If there are more than 1 components, that means it created a dedicated
    // message for user edit history. First fetch to see if we already have one
    const additionalMessageIDs =
      await this.messageRepository.getAdditionalMessageIds(
        threadMessage.messageId
      );

    if (additionalMessageIDs.length > 0) {
      // Edit existing
      const additionalMessage = await threadChannel.messages.fetch(
        additionalMessageIDs[0]
      );

      if (!additionalMessage) {
        this.logger.error(
          {
            threadId: threadId,
            messageId: additionalMessageIDs[0],
          },
          "Could not find additional message for user edited message"
        );
        return;
      }

      this.logger.debug(
        {
          additionalMessageId: additionalMessage.id,
          content: message.content,
        },
        "Editing existing user edit history message"
      );
      await additionalMessage.edit({
        // There will only be 1 component for edit history for now.
        components: updatedComponents[1],
        flags: MessageFlags.IsComponentsV2,
        // Preserve allowed mentions to none
        allowedMentions: { parse: [] },
      });

      return;
    } else {
      // Create a new message for user edit history
      this.logger.debug(
        {
          threadId: threadId,
          messageId: threadMessage.messageId,
          content: message.content,
        },
        "Creating new user edit history message"
      );

      const additionalMessage = await threadChannel.send({
        components: updatedComponents[1],
        flags: MessageFlags.IsComponentsV2,
        // Preserve allowed mentions to none
        allowedMentions: { parse: [] },
        reply: {
          // Reply to the original message in the thread
          messageReference: threadMessage.messageId,
        },
      });

      // Save the additional message ID
      await this.messageRepository.saveAdditionalMessageId(
        threadMessage.messageId,
        additionalMessage.id
      );
      this.logger.debug(
        {
          additionalMessageId: additionalMessage.id,
          threadId: threadId,
          messageId: threadMessage.messageId,
        },
        "Saved additional message ID for user edit history"
      );

      // This plain send() landed below the toolbar's overlay bearer,
      // stranding it mid-thread -- the toolbar must always be the last
      // thing in the thread.
      await this.toolbarService.bumpToBottom(threadId);
    }
  }

  async relayUserDeletedMessageToStaff(
    threadId: string,
    messageId: string
  ): Promise<void> {
    try {
      await withSpan(
        "message.relay_delete_to_staff",
        {
          "thread.id": threadId,
          "message.id": messageId,
        },
        async () => this._relayUserDeletedMessageToStaff(threadId, messageId)
      );
      recordMessageEditDelete("user_delete", "success");
    } catch (err) {
      recordMessageEditDelete("user_delete", "failure");
      throw err;
    }
  }

  private async _relayUserDeletedMessageToStaff(
    threadId: string,
    messageId: string
  ): Promise<void> {
    const threadMessage = await this.messageRepository.getByUserDMMessageId(
      messageId
    );

    // Deleted DM was relayed into a different (closed) thread, don't post
    // the notice into the user's current unrelated thread.
    if (threadMessage && threadMessage.threadId !== threadId) {
      this.logger.debug(
        {
          threadId,
          messageThreadId: threadMessage.threadId,
          messageId,
        },
        "Ignoring user delete for message in a different thread"
      );

      return;
    }

    const threadChannel = await this.client.channels.fetch(threadId);
    if (!threadChannel) {
      throw new Error(`Channel not found: ${threadId}`);
    }

    if (!threadChannel.isSendable()) {
      throw new Error(`Cannot send to channel: ${threadId}`);
    }

    this.logger.debug(
      {
        messageId,
      },
      "Relaying user deleted message to staff"
    );

    const msg = StaffThreadView.userReplyDeletedMessage(
      messageId,
      threadMessage?.messageId
    );

    await threadChannel.send(msg);

    // This plain send() landed below the toolbar's overlay bearer,
    // stranding it mid-thread -- the toolbar must always be the last
    // thing in the thread.
    await this.toolbarService.bumpToBottom(threadId);
  }

  // ---------------------------------------------------------------------------
  // Staff -> User

  /**
   * Relay a message from staff to a user via DM
   * @param client The Discord client
   * @param userId The Discord user ID to send the message to
   * @param staffUser The staff member who sent the message
   * @param content The message content
   * @param options Message options
   * @returns The ID of the relayed message
   */
  async relayStaffMessageToUser(
    threadId: string,
    userId: string,
    guild: UserThreadViewGuild,
    msg: StaffToUserMessage,
    options: StaffMessageOptions = defaultStaffMessageOptions
  ): Promise<void> {
    try {
      await withSpan(
        "message.relay_to_user",
        {
          "thread.id": threadId,
          "user.id": userId,
          "message.anonymous": options.anonymous,
          "message.plain_text": options.plainText,
          "message.is_snippet": options.snippet,
        },
        async () => this._relayStaffMessageToUser(threadId, userId, guild, msg, options)
      );
    } catch (err) {
      // The dm_blocked case is recorded inside _relayStaffMessageToUser
      // itself since it returns normally (no throw) after handling the
      // blocked DM -- this catch only sees genuinely thrown failures.
      recordMessageRelay("staff_to_user", "failure", classifyDiscordError(err));
      throw err;
    }
  }

  private async _relayStaffMessageToUser(
    threadId: string,
    userId: string,
    guild: UserThreadViewGuild,
    msg: StaffToUserMessage,
    options: StaffMessageOptions
  ): Promise<void> {
    // Fetch the user to DM
    const user = await this.client.users.fetch(userId);

    // Attachments are re-uploaded to the staff thread.
    // DM message attachments use the URLs from the original message
    this.logger.debug(
      {
        recipient: user.username,
        content: msg.content,
        attachments: msg.attachments.length,
      },
      "Relaying staff message to user"
    );

    // -------------------------------------------------------------------------
    // STAFF THREAD
    // Download the attachments and re-upload them to the staff thread
    const files = await downloadAttachments(
      msg.attachments,
      this.getUploadLimitBytes()
    );

    // Unlike user messages, there's no link fallback here -- the staff
    // command message (and its attachment URLs) gets deleted after relaying,
    // so fail before posting anything rather than silently dropping files.
    if (files.length !== msg.attachments.length) {
      throw new Error(
        `Could not re-upload ${
          msg.attachments.length - files.length
        } attachment(s): too large or failed to download`
      );
    }

    const emojis = await this.emojiRepository.getEmojiMap(StaffThreadEmojis);

    // Re-send to show the message was sent and how it looks
    const components = StaffThreadView.staffReplyComponents(
      {
        ...msg,
        attachments: files.map((file) => ({
          // Need to use the file name from the downloadedAttachments, as the
          // name is modified to be unique.
          name: file.name!,
          // Does not use URL, only name for reference
          url: "DUMMY",
        })),
      },
      emojis,
      options
    );

    const staffThread = await this.client.channels.fetch(threadId);
    if (!staffThread) {
      throw new Error(`Thread channel not found: ${threadId}`);
    }

    if (!staffThread.isSendable()) {
      throw new Error(`Cannot send to channel: ${threadId}`);
    }

    // Need to send the message with attachments first to the staff thread.
    // We use the attachments in this message to send to the user. Relayed
    // with the toolbar composed on top -- see ToolbarService.relay.
    const threadStaffMsg = await this.toolbarService.relay(threadId, {
      components,
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: { parse: [] },
      // New staff messages with attachments, need to be uploaded.
      files,
    });

    let attachmentURLs: string[] = [];
    let stickers: MessageSticker[] = [];
    let relayedMsg;
    try {
      // Extract the attachment URLs from the message
      ({ attachmentUrls: attachmentURLs, stickers } =
        extractComponentImages(threadStaffMsg));

      this.logger.debug(
        { attachmentURLs, stickers },
        "Extracted attachment URLs and stickers from staff message"
      );

      // -------------------------------------------------
      // USER DM
      // Format the message for user facing DM

      // Create a new message object with extracted attachment URLs
      const msgWithExtractedAttachments: StaffToUserMessage = {
        ...msg,
        attachments: attachmentURLs.map((url, index) => ({
          id: `extracted-${index}`,
          name: msg.attachments[index]?.name || `attachment-${index}`,
          url,
        })),
        stickers,
      };

      // Use the extracted attachment URLs and stickers to build the message
      const message = await UserThreadView.staffMessage(
        guild,
        msgWithExtractedAttachments,
        options
      );

      relayedMsg = await user.send(message);
    } catch (error) {
      // The staff message is already posted (possibly as the toolbar
      // bearer), so it needs a row and a failed render for any error --
      // otherwise a later strip skips it and it looks delivered.
      await this.markStaffMessageFailed(threadId, threadStaffMsg, msg, options, {
        emojis,
        attachmentURLs,
        stickers,
      });

      const undeliverableReason = getUndeliverableDMReason(error);
      if (!undeliverableReason) {
        throw error;
      }

      this.logger.debug(
        {
          userId: user.id,
          threadId: threadId,
          reason: undeliverableReason,
          error: (error as Error).message,
        },
        "Cannot DM user, reply not delivered"
      );

      // Recorded before the best-effort follow-ups below so their failure
      // can't turn a handled undeliverable DM into a generic failure.
      recordMessageRelay("staff_to_user", "failure", "dm_blocked");

      try {
        const errorMessage =
          StaffThreadView.userDMsDisabledError(undeliverableReason);
        await staffThread.send({
          ...errorMessage,
          reply: {
            messageReference: threadStaffMsg.id,
          },
        });
      } catch (err) {
        this.logger.error(
          { threadId, messageId: threadStaffMsg.id, error: (err as Error).message },
          "Failed to send DM failure notice to staff thread"
        );
      }

      try {
        // This plain send() landed below the toolbar's overlay bearer,
        // stranding it mid-thread -- the toolbar must always be the last
        // thing in the thread.
        await this.toolbarService.bumpToBottom(threadId);
      } catch (err) {
        this.logger.error(
          { threadId, error: (err as Error).message },
          "Failed to move toolbar to bottom after DM failure notice"
        );
      }

      return;
    }

    // ------------------------------------------------
    // Persist message
    await this.saveStaffMessage({
      threadId: threadId,
      threadMessageId: threadStaffMsg.id,
      relayedMessageId: relayedMsg.id,
      authorId: msg.author.id,
      content: msg.content,
      isAnonymous: options.anonymous,
      isPlainText: options.plainText,
      isSnippet: options.snippet,
      snippetName: options.snippetName,
      attachmentUrls: attachmentURLs,
      stickers: stickers,
    });

    recordMessageRelay("staff_to_user", "success");

    if (options.snippet) {
      recordSnippetUsage();
    }
  }

  /**
   * Persists a staff message whose DM relay failed and re-renders it as
   * failed. Never throws -- the caller still has to report the original
   * failure.
   */
  private async markStaffMessageFailed(
    threadId: string,
    threadStaffMsg: DiscordMessage,
    msg: StaffToUserMessage,
    options: StaffMessageOptions,
    extracted: {
      emojis: StaffThreadEmojis;
      attachmentURLs: string[];
      stickers: MessageSticker[];
    }
  ): Promise<void> {
    try {
      // A failed send never produces a relayed message, so this row is the
      // only thing that lets a toolbar strip re-render it as failed.
      await this.saveStaffMessage({
        threadId,
        threadMessageId: threadStaffMsg.id,
        relayedMessageId: null,
        authorId: msg.author.id,
        content: msg.content,
        isAnonymous: options.anonymous,
        isPlainText: options.plainText,
        isSnippet: options.snippet,
        snippetName: options.snippetName,
        attachmentUrls: extracted.attachmentURLs,
        stickers: extracted.stickers,
      });
      await this.messageRepository.setDmFailed(threadStaffMsg.id, true);
    } catch (err) {
      this.logger.error(
        { threadId, messageId: threadStaffMsg.id, error: (err as Error).message },
        "Failed to persist staff message after user DM failure"
      );
    }

    try {
      const failedComponents = StaffThreadView.staffReplyComponents(
        msg,
        extracted.emojis,
        options,
        { failed: true }
      );
      const editOptions = await this.toolbarService.reapplyIfBearer(
        threadId,
        threadStaffMsg.id,
        {
          components: failedComponents,
          flags: MessageFlags.IsComponentsV2,
          allowedMentions: { parse: [] },
        }
      );
      await threadStaffMsg.edit(editOptions);
    } catch (err) {
      this.logger.error(
        { threadId, messageId: threadStaffMsg.id, error: (err as Error).message },
        "Failed to edit staff thread message after user DM failure"
      );
    }
  }

  async saveStaffMessage(options: {
    threadId: string;
    threadMessageId: string;
    relayedMessageId: string | null;
    authorId: string;
    content: string;
    isAnonymous: boolean;
    isPlainText: boolean;
    isSnippet: boolean;
    snippetName?: string;
    attachmentUrls: string[];
    stickers: MessageSticker[];
  }): Promise<void> {
    await this.messageRepository.saveMessage({
      threadId: options.threadId,
      messageId: options.threadMessageId,
      isStaff: true,
      authorId: options.authorId,
      staffRelayedMessageId: options.relayedMessageId,
      // Not user
      userDmMessageId: null,
      content: options.content,
      isAnonymous: options.isAnonymous,
      isPlainText: options.isPlainText,
      isSnippet: options.isSnippet,
      snippetName: options.snippetName ?? null,
      attachmentUrls: options.attachmentUrls,
      stickers: options.stickers,
    });
  }

  /**
   * Relay an edited message from staff to a user
   * @param staffViewMessageId The ID of the staff message
   * @param userId The Discord user ID to send the message to
   * @param guild The guild
   * @param staffUser The staff member who edited the message
   * @param content The new message content
   * @param options Message options
   */
  async editStaffMessage(
    staffViewMessageId: string,
    userId: string,
    guild: UserThreadViewGuild,
    msg: StaffToUserMessage
  ): Promise<EditStaffMessageResult> {
    try {
      const result = await withSpan(
        "message.edit_staff",
        {
          "message.id": staffViewMessageId,
          "user.id": userId,
        },
        async () => this._editStaffMessage(staffViewMessageId, userId, guild, msg)
      );
      recordMessageEditDelete("staff_edit", result.ok ? "success" : "failure");
      return result;
    } catch (err) {
      recordMessageEditDelete("staff_edit", "failure");
      throw err;
    }
  }

  private async _editStaffMessage(
    staffViewMessageId: string,
    userId: string,
    guild: UserThreadViewGuild,
    msg: StaffToUserMessage
  ): Promise<EditStaffMessageResult> {
    // Fetch the user to DM
    const user = await this.client.users.fetch(userId);

    // Fetch the original message from the database
    const messageData = await this.messageRepository.getByThreadMessageId(
      staffViewMessageId
    );
    // No row means it isn't a relayed message at all -- e.g. replying to a
    // standalone toolbar message. Same staff-facing answer as a user message.
    if (!messageData || messageData.isUser()) {
      this.logger.debug(
        {
          messageId: staffViewMessageId,
          found: !!messageData,
        },
        "Cannot edit relayed staff message: not a staff message"
      );

      return {
        ok: false,
        message:
          "You can only edit staff messages. Make sure to reply to the staff message you want to edit.",
      };
    }

    const threadChannel = await this.client.channels.fetch(
      messageData.threadId
    );

    if (!threadChannel) {
      throw new Error(`Thread channel not found: ${messageData.threadId}`);
    }

    if (!threadChannel.isThread()) {
      throw new Error(`Not thread: ${messageData.threadId}`);
    }

    const originalMessage = await threadChannel.messages.fetch(
      staffViewMessageId
    );

    const { attachmentUrls, stickers } =
      extractComponentImages(originalMessage);

    this.logger.debug(
      {
        attachmentUrls,
        stickers,
        originalStaffMessage: originalMessage,
        messageData,
      },
      "Editing relayed staff message"
    );

    // ----
    // STAFF MODMAIL THREAd
    // Send a staff view of the edited message
    const staffFullUser = await this.client.users.fetch(messageData.authorId);
    const emojis = await this.emojiRepository.getEmojiMap(StaffThreadEmojis);

    const components = StaffThreadView.staffReplyComponents(
      {
        author: staffFullUser,
        // message
        id: messageData.messageId,
        content: msg.content,
        attachments: attachmentUrls,
        stickers: stickers,
        forwarded: msg.forwarded,
        createdTimestamp: msg.createdTimestamp,
      },
      emojis,
      {
        anonymous: messageData.isAnonymous,
        plainText: messageData.isPlainText,
        snippet: messageData.isSnippet,
      },
      {
        editedById: msg.author.id,
      }
    );

    // Persist the new content and editor so a later toolbar-overlay strip
    // re-render shows current text and keeps the "Edited by" badge.
    await this.messageRepository.updateStaffMessageContent(
      messageData.messageId,
      msg.content,
      msg.author.id
    );

    // Edit the staff message
    const editOptions = await this.toolbarService.reapplyIfBearer(
      messageData.threadId,
      messageData.messageId,
      {
        components,
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] },
      }
    );
    await threadChannel.messages.edit(messageData.messageId, editOptions);

    // -------------------------------------------------------------------------
    // USER DM
    // Re-build staff message with new content
    // Exclude flags since they are incompatible with editing
    const { flags, ...newMessage } = await UserThreadView.staffMessage(
      guild,
      {
        ...msg,
        // Update the attachments and stickers from msg URLs
        attachments: attachmentUrls,
        stickers: stickers,
      },
      {
        anonymous: messageData.isAnonymous,
        plainText: messageData.isPlainText,
        snippet: messageData.isSnippet,
      }
    );

    // Edit user dm message
    const dmChannel = await user.createDM();
    await dmChannel.messages.edit(
      messageData.staffRelayedMessageId,
      newMessage
    );

    return {
      ok: true,
    };
  }

  /**
   * Delete a relayed message from staff
   * @param recipientUserId The Discord user ID to delete a message from
   * @param messageId The ID of the deleted message
   */
  async deleteStaffMessage(
    recipientUserId: string,
    staffViewMessageId: string,
    deletedById: string
  ): Promise<DeleteStaffMessageResult> {
    try {
      const result = await withSpan(
        "message.delete_staff",
        {
          "message.id": staffViewMessageId,
          "user.id": recipientUserId,
          "deleted_by.id": deletedById,
        },
        async () => this._deleteStaffMessage(recipientUserId, staffViewMessageId, deletedById)
      );
      recordMessageEditDelete("staff_delete", result.ok ? "success" : "failure");
      return result;
    } catch (err) {
      recordMessageEditDelete("staff_delete", "failure");
      throw err;
    }
  }

  private async _deleteStaffMessage(
    recipientUserId: string,
    staffViewMessageId: string,
    deletedById: string
  ): Promise<DeleteStaffMessageResult> {
    // -------------------------------------------------------------------------
    // DATA REQUIREMENTS

    // Fetch the user to DM
    const user = await this.client.users.fetch(recipientUserId);

    // Fetch the original message from the database
    const messageData = await this.messageRepository.getByThreadMessageId(
      staffViewMessageId
    );
    // No row means it isn't a relayed message at all -- e.g. replying to a
    // standalone toolbar message. Same staff-facing answer as a user message.
    if (!messageData || messageData.isUser()) {
      this.logger.debug(
        { messageId: staffViewMessageId, found: !!messageData },
        "Cannot delete relayed staff message: not a staff message"
      );

      return {
        ok: false,
        message:
          "You can only delete staff messages. Make sure to reply to the staff message you want to delete.",
      };
    }

    if (messageData.isDeleted) {
      return {
        ok: false,
        message: "Message is already deleted",
      };
    }

    this.logger.debug(messageData, "Deleting relayed staff message");

    // -------------------------------------------------------------------------
    // USER DM

    // Delete the message
    const dmChannel = await user.createDM();
    await dmChannel.messages.delete(messageData.staffRelayedMessageId);

    // -------------------------------------------------------------------------
    // MODMAIL STAFF THREAD

    // Update the staff message in thread
    const threadChannel = await this.client.channels.fetch(
      messageData.threadId
    );

    if (!threadChannel) {
      throw new Error(`Thread channel not found: ${messageData.threadId}`);
    }

    if (!threadChannel.isThread()) {
      throw new Error(`Not thread: ${messageData.threadId}`);
    }

    const originalMessage = await threadChannel.messages.fetch(
      messageData.messageId
    );
    if (!originalMessage) {
      throw new Error(`Message not found: ${messageData.messageId}`);
    }

    const { attachmentUrls: attachmentURLs, stickers } =
      extractComponentImages(originalMessage);

    // Re-build staff message
    const staffUser = await this.client.users.fetch(messageData.authorId);
    const emojis = await this.emojiRepository.getEmojiMap(StaffThreadEmojis);
    const components = StaffThreadView.staffReplyComponents(
      {
        author: staffUser,
        id: messageData.messageId,
        content: messageData.content,
        attachments: attachmentURLs,
        stickers: stickers,
        forwarded: messageData.forwarded,
        createdTimestamp: originalMessage.createdTimestamp,
      },
      emojis,
      {
        anonymous: messageData.isAnonymous,
        plainText: messageData.isPlainText,
        snippet: messageData.isSnippet,
      },
      {
        deletedById: deletedById,
      }
    );

    // Edit the message
    const editOptions = await this.toolbarService.reapplyIfBearer(
      messageData.threadId,
      messageData.messageId,
      {
        components,
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] },
      }
    );
    await threadChannel.messages.edit(messageData.messageId, editOptions);

    await this.messageRepository.deleteMessage(messageData.messageId, deletedById);

    return {
      ok: true,
    };
  }

  /**
   * Sends the initial welcome message to a user when they create a new thread
   * @param userId The Discord user ID to send the welcome message to
   * @param channelId The thread channel ID
   * @returns The initial message content
   */
  async sendInitialMessageToUser(userId: string): Promise<string> {
    // Fetch the user
    const user = await this.client.users.fetch(userId);

    // Fetch the modmail guild
    const guild = this.client.guilds.cache.get(this.config.guildId);
    if (!guild) {
      throw new Error(`Guild not found: ${this.config.guildId}`);
    }

    const guildConfig = await this.configRepository.getConfig(guild.id);

    // Generate initial message
    const initialMessage = UserThreadView.initialMessage(
      guild,
      guildConfig.initialMessage
    );

    // Send to user
    await user.send(initialMessage);

    return guildConfig.initialMessage;
  }

  async sendInitialMessageToStaff(
    channelId: string,
    content: string
  ): Promise<void> {
    await this.sendSystemMessageToStaff(
      channelId,
      StaffThreadView.systemMessage(content, {
        audience: "user",
        title: "Automated greeting",
      })
    );
  }

  /**
   * Posts a system message warning staff if the user is a new member, has a
   * new account, or isn't in the server. The thread's header already lists
   * these, but it scrolls out of view as soon as the thread starts, so this
   * repeats them next to the user's first message. Does nothing if there are
   * no warnings.
   */
  async sendUserWarningsToStaff(
    channelId: string,
    userId: string
  ): Promise<void> {
    const guild = this.client.guilds.cache.get(this.config.guildId);
    if (!guild) {
      throw new Error(`Guild not found: ${this.config.guildId}`);
    }

    let member: GuildMember | null = null;
    try {
      // Single member fetch by ID is a REST call, no members intent needed
      member = await guild.members.fetch(userId);
    } catch {
      // Not a member of the server
    }
    const user = await this.client.users.fetch(userId);

    const warnings = StaffThreadView.userWarnings({ user, member });
    if (warnings.length === 0) {
      return;
    }

    await this.sendSystemMessageToStaff(
      channelId,
      StaffThreadView.userWarningsMessage(warnings)
    );
  }

  private async sendSystemMessageToStaff(
    channelId: string,
    msg: MessageCreateOptions
  ): Promise<void> {
    // Plain send, not a relay -- system messages have no DB row (they're
    // never edited/deleted like a real relayed message), so they can't be
    // faithfully re-rendered by a toolbar-overlay strip. This lands below
    // the toolbar's overlay bearer and strands it mid-thread -- the caller
    // (DMController, for the new-thread path this is only ever used in)
    // is responsible for calling bumpToolbarToBottom afterward.
    const channel = await this.client.channels.fetch(channelId);
    if (!channel || !channel.isSendable()) {
      throw new Error(`Cannot send to channel: ${channelId}`);
    }
    await channel.send(msg);
  }

  /**
   * Moves the toolbar back to the bottom of the thread channel. Needed
   * after any plain (non-relay) send into the thread -- the design
   * invariant is "the toolbar is always the last thing in the thread".
   */
  async bumpToolbarToBottom(channelId: string): Promise<void> {
    await this.toolbarService.bumpToBottom(channelId);
  }
}
