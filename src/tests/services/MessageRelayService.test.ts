import {
  Client,
  Collection,
  type Snowflake,
  TextChannel,
  User,
  Guild,
  MessageFlags,
  AttachmentBuilder,
  DiscordAPIError,
  RESTJSONErrorCodes,
} from "discord.js";
import {
  MessageRelayService,
  type Attachment,
} from "../../services/MessageRelayService";
import {
  UserThreadView,
  type UserThreadViewGuild,
  type UserThreadViewUser,
} from "views/UserThreadView";
import { StaffThreadView } from "views/StaffThreadView";
import type {
  UserToStaffMessage,
  StaffToUserMessage,
} from "../../models/relayMessage";

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { randomSnowflakeID } from "tests/utils/snowflake";
import type { BotConfig } from "models/botConfig.model";
import * as util from "views/util";
import * as metrics from "utils/metrics";
import { CANNOT_SEND_MESSAGES_NO_MUTUAL_GUILDS } from "utils/discordErrors";

describe("MessageRelayService", () => {
  afterEach(() => {
    mock.restore();
  });

  let client: Client;
  let service: MessageRelayService;
  let config: BotConfig;
  let configRepository: any;
  let threadRepository: any;
  let messageRepository: any;
  let emojiRepository: any;
  let toolbarService: any;
  let emojiMap: Map<any, any>;
  const guildId = "123456789";

  beforeEach(() => {
    client = new Client({ intents: [] });

    configRepository = {
      getConfig: mock().mockResolvedValue({
        guildId,
        forumChannelId: randomSnowflakeID(),
        openTagId: randomSnowflakeID(),
        initialMessage: "Welcome to modmail!",
      }),
    } as unknown as {
      getConfig: () => Promise<BotConfig>;
    };

    threadRepository = {
      // Add any thread repository methods that might be needed
    };

    toolbarService = {
      relay: mock().mockResolvedValue({ id: "folded-message-id" }),
      reapplyIfBearer: mock().mockImplementation(
        async (_threadChannelId: string, _messageId: string, base: unknown) => base
      ),
      bumpToBottom: mock().mockResolvedValue(undefined),
    };

    messageRepository = {
      saveMessage: mock().mockResolvedValue({}),
      getByThreadMessageId: mock().mockResolvedValue(null),
      getByUserDMMessageId: mock().mockResolvedValue(null),
      setDmFailed: mock().mockResolvedValue(undefined),
      updateStaffMessageContent: mock().mockResolvedValue(undefined),
    };

    emojiMap = new Map();
    emojiRepository = {
      getEmojiMap: mock().mockResolvedValue(emojiMap),
    };

    config = {
      guildId,
    } as unknown as BotConfig;
    service = new MessageRelayService(
      config,
      client,
      configRepository,
      threadRepository,
      messageRepository,
      emojiRepository,
      toolbarService
    );
  });

  describe("relayUserMessageToStaff", () => {
    it("should relay user message to staff", async () => {
      const channelId = randomSnowflakeID();
      const message: UserToStaffMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "User#1234",
          displayName: "User",
          displayAvatarURL: () => "https://example.com/avatar.png",
        },
        content: "Hello, staff!",
        attachments: [],
        stickers: [],
        createdTimestamp: Date.now(),
      };

      const threadChannel = {
        isSendable: mock().mockReturnValue(true),
        isThread: mock().mockReturnValue(true),
      } as unknown as TextChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(threadChannel);
      spyOn(StaffThreadView, "userInitialReplyMessage").mockResolvedValue({
        components: [],
      });
      toolbarService.relay.mockResolvedValue({ id: "relayed-message-id" });

      const result = await service.relayUserMessageToStaff(channelId, message);

      expect(client.channels.fetch).toHaveBeenCalledWith(channelId);
      expect(StaffThreadView.userInitialReplyMessage).toHaveBeenCalledWith(
        message,
        emojiMap,
        expect.any(Number)
      );
      expect(toolbarService.relay).lastCalledWith(channelId, {
        components: [],
      });
      expect(messageRepository.saveMessage).toHaveBeenCalledWith({
        threadId: channelId,
        messageId: "relayed-message-id",
        isStaff: false,
        authorId: message.author.id,
        userDmMessageId: message.id,
        content: message.content,
        staffRelayedMessageId: null,
        isAnonymous: null,
        isPlainText: null,
        isSnippet: null,
        attachmentUrls: [],
        stickers: [],
      });
      expect(result).toBe(true);
    });

    it("schedules image transcripts only after the message row is saved", async () => {
      const order: string[] = [];
      const imageTranscripts = {
        schedule: mock().mockImplementation(() => order.push("schedule")),
      };
      messageRepository.saveMessage.mockImplementation(async () => {
        order.push("save");
        return {};
      });
      service = new MessageRelayService(
        config,
        client,
        configRepository,
        threadRepository,
        messageRepository,
        emojiRepository,
        toolbarService,
        imageTranscripts
      );

      const channelId = randomSnowflakeID();
      const attachments = [
        {
          name: "shot.png",
          url: "https://example.com/shot.png",
          contentType: "image/png",
          size: 10,
        },
      ];
      const message: UserToStaffMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "User#1234",
          displayName: "User",
          displayAvatarURL: () => "https://example.com/avatar.png",
        },
        content: "",
        attachments,
        stickers: [],
        createdTimestamp: Date.now(),
      };

      spyOn(client.channels, "fetch").mockResolvedValue({
        isSendable: mock().mockReturnValue(true),
        isThread: mock().mockReturnValue(true),
      } as unknown as TextChannel);
      spyOn(StaffThreadView, "userInitialReplyMessage").mockResolvedValue({
        components: [],
      });
      toolbarService.relay.mockResolvedValue({ id: "relayed-message-id" });

      await service.relayUserMessageToStaff(channelId, message);

      expect(order).toEqual(["save", "schedule"]);
      expect(imageTranscripts.schedule).toHaveBeenCalledWith({
        threadId: channelId,
        relayedMessageId: "relayed-message-id",
        attachments,
      });
    });

    it("should relay attachments to staff", async () => {
      const channelId = randomSnowflakeID();

      const message: UserToStaffMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "User#1234",
          displayName: "User",
          displayAvatarURL: () => "https://example.com/avatar.png",
        },
        content: "Hello, staff!",
        attachments: [
          {
            name: "file1.txt",
            url: "https://example.com/file1.txt",
          },
        ],
        stickers: [],
        createdTimestamp: Date.now(),
      };

      const threadChannel = {
        isSendable: mock().mockReturnValue(true),
        isThread: mock().mockReturnValue(true),
      } as unknown as TextChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(threadChannel);
      spyOn(StaffThreadView, "userInitialReplyMessage").mockResolvedValue({
        embeds: [],
        files: ["https://example.com/file1.txt"],
      });
      toolbarService.relay.mockResolvedValue({ id: "relayed-message-id" });

      const result = await service.relayUserMessageToStaff(channelId, message);

      expect(client.channels.fetch).lastCalledWith(channelId);
      expect(StaffThreadView.userInitialReplyMessage).lastCalledWith(
        message,
        emojiMap,
        expect.any(Number)
      );
      expect(toolbarService.relay).lastCalledWith(channelId, {
        embeds: [],
        files: ["https://example.com/file1.txt"],
      });
      expect(messageRepository.saveMessage).toHaveBeenCalledWith({
        threadId: channelId,
        messageId: "relayed-message-id",
        isStaff: false,
        authorId: message.author.id,
        userDmMessageId: message.id,
        content: message.content,
        staffRelayedMessageId: null,
        isAnonymous: null,
        isPlainText: null,
        isSnippet: null,
        attachmentUrls: ["https://example.com/file1.txt"],
        stickers: [],
      });
      expect(result).toBe(true);
    });

    it("should throw an error if channel is not found", async () => {
      const channelId = randomSnowflakeID();
      const message: UserToStaffMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "User#1234",
          displayName: "User",
          displayAvatarURL: () => "https://example.com/avatar.png",
        },
        content: "Hello, staff!",
        attachments: [],
        stickers: [],
        createdTimestamp: Date.now(),
      };

      spyOn(client.channels, "fetch").mockResolvedValue(null);

      expect(
        service.relayUserMessageToStaff(channelId, message)
      ).rejects.toThrow(`Channel not found: ${channelId}`);
    });

    it("should throw an error if channel is not a thread", async () => {
      const channelId = randomSnowflakeID();
      const message: UserToStaffMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "User#1234",
          displayName: "User",
          displayAvatarURL: () => "https://example.com/avatar.png",
        },
        content: "Hello, staff!",
        attachments: [],
        stickers: [],
        createdTimestamp: Date.now(),
      };

      // A non-thread channel (e.g. regular text channel) should be rejected.
      // We no longer gate on isSendable() since it can return false after restart
      // due to guild.members.me not being cached yet.
      const nonThreadChannel = {
        isSendable: mock().mockReturnValue(true),
        isThread: mock().mockReturnValue(false),
      } as unknown as TextChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(nonThreadChannel);

      expect(
        service.relayUserMessageToStaff(channelId, message)
      ).rejects.toThrow(`Channel is not a thread: ${channelId}`);
    });
  });

  describe("relayUserEditedMessageToStaff", () => {
    function editedMessage(content: string): UserToStaffMessage {
      return {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "User#1234",
          displayName: "User",
          displayAvatarURL: () => "https://example.com/avatar.png",
        },
        content,
        attachments: [],
        stickers: [],
        createdTimestamp: Date.now(),
      };
    }

    beforeEach(() => {
      messageRepository.saveNewMessageVersion = mock().mockResolvedValue(
        undefined
      );
      messageRepository.getMessageVersions = mock().mockResolvedValue([]);
    });

    it("ignores updates with unchanged content (embed unfurl)", async () => {
      const threadId = randomSnowflakeID();
      messageRepository.getByUserDMMessageId.mockResolvedValue({
        threadId,
        messageId: "relay-id",
        content: "check https://example.com",
      });
      const fetchSpy = spyOn(client.channels, "fetch");

      await service.relayUserEditedMessageToStaff(
        threadId,
        editedMessage("check https://example.com")
      );

      expect(messageRepository.saveNewMessageVersion).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("ignores edits of messages relayed into a different thread", async () => {
      messageRepository.getByUserDMMessageId.mockResolvedValue({
        threadId: "old-closed-thread",
        messageId: "relay-id",
        content: "old",
      });
      const fetchSpy = spyOn(client.channels, "fetch");

      await service.relayUserEditedMessageToStaff(
        "current-open-thread",
        editedMessage("new")
      );

      expect(messageRepository.saveNewMessageVersion).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("relays edits with changed content", async () => {
      const threadId = randomSnowflakeID();
      messageRepository.getByUserDMMessageId.mockResolvedValue({
        threadId,
        messageId: "relay-id",
        content: "old",
      });
      const edit = mock().mockResolvedValue(undefined);
      spyOn(client.channels, "fetch").mockResolvedValue({
        isSendable: () => true,
        messages: { edit },
      } as any);
      const componentsSpy = spyOn(
        StaffThreadView,
        "userReplyComponents"
      ).mockReturnValue([[]] as any);

      await service.relayUserEditedMessageToStaff(threadId, editedMessage("new"));

      expect(messageRepository.saveNewMessageVersion).toHaveBeenCalledWith(
        "relay-id",
        "new"
      );
      expect(edit).toHaveBeenCalledWith("relay-id", expect.anything());
      componentsSpy.mockRestore();
    });
  });

  describe("relayUserDeletedMessageToStaff", () => {
    it("does not post a notice for messages in a different thread", async () => {
      messageRepository.getByUserDMMessageId.mockResolvedValue({
        threadId: "old-closed-thread",
        messageId: "relay-id",
      });
      const fetchSpy = spyOn(client.channels, "fetch");

      await service.relayUserDeletedMessageToStaff(
        "current-open-thread",
        randomSnowflakeID()
      );

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(toolbarService.bumpToBottom).not.toHaveBeenCalled();
    });

    it("posts a notice in the message's own thread", async () => {
      const threadId = randomSnowflakeID();
      messageRepository.getByUserDMMessageId.mockResolvedValue({
        threadId,
        messageId: "relay-id",
      });
      const send = mock().mockResolvedValue({});
      spyOn(client.channels, "fetch").mockResolvedValue({
        isSendable: () => true,
        send,
      } as any);

      await service.relayUserDeletedMessageToStaff(threadId, randomSnowflakeID());

      expect(send).toHaveBeenCalled();
      expect(toolbarService.bumpToBottom).toHaveBeenCalledWith(threadId);
    });
  });

  describe("relayStaffMessageToUser", () => {
    it("fails before posting if an attachment can't be re-uploaded", async () => {
      spyOn(client.users, "fetch").mockResolvedValue({} as User);
      const downloadSpy = spyOn(util, "downloadAttachments").mockResolvedValue(
        []
      );

      await expect(
        service.relayStaffMessageToUser(
          randomSnowflakeID(),
          randomSnowflakeID(),
          { name: "Guild", iconURL: () => null },
          {
            id: randomSnowflakeID(),
            author: {
              id: randomSnowflakeID(),
              username: "staff",
              displayName: "Staff",
              displayAvatarURL: () => "",
            },
            content: "see file",
            attachments: [{ name: "huge.zip", url: "https://cdn/huge.zip" }],
            stickers: [],
            createdTimestamp: Date.now(),
          },
          { anonymous: false, plainText: false, snippet: false }
        )
      ).rejects.toThrow("Could not re-upload 1 attachment(s)");

      expect(toolbarService.relay).not.toHaveBeenCalled();
      downloadSpy.mockRestore();
    });

    it("should relay staff message to user", async () => {
      const threadId = randomSnowflakeID();
      const userId = randomSnowflakeID();
      const guild = {} as UserThreadViewGuild;
      const content = "Hello, user!";
      const options = { anonymous: true, plainText: false, snippet: false };

      // Create a RelayMessage object instead of separate staffUser and content
      const msg: StaffToUserMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "Staff#1234",
          displayName: "Staff",
          displayAvatarURL: () => "https://example.com/staff-avatar.png",
        },
        content,
        attachments: [],
        stickers: [],
        createdTimestamp: Date.now(),
      };

      const relayedMsg = {
        id: "relayed-message-id",
        channel: {
          id: "dm-channel-id",
        },
      };

      const user = {
        send: mock().mockResolvedValue(relayedMsg),
      } as unknown as User;

      // --- Additional mocks for staff thread ---
      const staffThreadChannel = {
        send: mock(),
        isSendable: mock().mockReturnValue(true),
      } as unknown as TextChannel;

      toolbarService.relay.mockResolvedValue({
        id: "staff-thread-message-id",
        // Simulate Discord.js message object for extractComponentImages
        attachments: { values: () => [] },
        stickers: [],
      });

      spyOn(client.channels, "fetch").mockResolvedValue(staffThreadChannel);
      spyOn(client.users, "fetch").mockResolvedValue(user);

      // Mock StaffThreadView.staffReplyComponents
      spyOn(StaffThreadView, "staffReplyComponents").mockReturnValue([]);
      // Mock downloadAttachments and extractComponentImages utilities
      spyOn(util, "downloadAttachments").mockResolvedValue([]);
      spyOn(util, "extractComponentImages").mockReturnValue({
        attachmentUrls: [],
        stickers: [],
      });

      spyOn(UserThreadView, "staffMessage").mockResolvedValue({
        content: "Formatted message",
      });

      await service.relayStaffMessageToUser(
        threadId,
        userId,
        guild,
        msg,
        options
      );

      expect(client.users.fetch, "should fetch user").toHaveBeenCalledWith(
        userId
      );
      expect(UserThreadView.staffMessage).toHaveBeenCalledWith(
        guild,
        msg,
        options
      );
      expect(user.send).toHaveBeenCalledWith({
        content: "Formatted message",
      });
      expect(client.channels.fetch).toHaveBeenCalledWith(threadId);
      expect(toolbarService.relay).toHaveBeenCalled();
    });

    it("should relay staff message with attachments using proper attachment names", async () => {
      const threadId = randomSnowflakeID();
      const userId = randomSnowflakeID();
      const guild = {} as UserThreadViewGuild;
      const content = "Here are the files you requested";
      const options = { anonymous: false, plainText: false, snippet: false };

      // Staff message with multiple attachments
      const msg: StaffToUserMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "Staff#1234",
          displayName: "Staff Member",
          displayAvatarURL: () => "https://example.com/staff-avatar.png",
        },
        content,
        attachments: [
          {
            name: "document.pdf",
            url: "https://cdn.discord.com/attachments/original/document.pdf",
          },
          {
            name: "image.png",
            url: "https://cdn.discord.com/attachments/original/image.png",
          },
        ],
        stickers: [],
        createdTimestamp: Date.now(),
      };

      const user = {
        send: mock().mockResolvedValue({
          id: "user-dm-message-id",
          channel: { id: "dm-channel-id" },
        }),
      } as unknown as User;

      // Mock downloaded attachments with proper naming from downloadAttachments function
      const mockDownloadedAttachments = [
        { name: "0-document.pdf", attachment: Buffer.from("pdf-data") },
        { name: "1-image.png", attachment: Buffer.from("image-data") },
      ] as AttachmentBuilder[];

      // Mock staff thread message after sending with attachments
      const staffThreadMessage = {
        id: "staff-thread-message-id",
        attachments: {
          values: () => [
            {
              id: "reup-attachment1",
              name: "0-document.pdf", // Name as modified by downloadAttachments
              url: "https://cdn.discord.com/attachments/thread/0-document.pdf",
            },
            {
              id: "reup-attachment2",
              name: "1-image.png", // Name as modified by downloadAttachments
              url: "https://cdn.discord.com/attachments/thread/1-image.png",
            },
          ],
        },
        stickers: [],
      };

      const staffThreadChannel = {
        send: mock(),
        isSendable: mock().mockReturnValue(true),
      } as unknown as TextChannel;

      toolbarService.relay.mockResolvedValue(staffThreadMessage);

      spyOn(client.channels, "fetch").mockResolvedValue(staffThreadChannel);
      spyOn(client.users, "fetch").mockResolvedValue(user);

      // Mock downloadAttachments to return properly named attachments
      spyOn(util, "downloadAttachments").mockResolvedValue(
        mockDownloadedAttachments
      );

      // Mock extractComponentImages to return the re-uploaded attachment URLs
      spyOn(util, "extractComponentImages").mockReturnValue({
        attachmentUrls: [
          "https://cdn.discord.com/attachments/thread/0-document.pdf",
          "https://cdn.discord.com/attachments/thread/1-image.png",
        ],
        stickers: [],
      });

      // Mock StaffThreadView.staffReplyComponents to verify proper attachment names are passed
      const mockStaffReplyComponents = mock().mockReturnValue([]);
      spyOn(StaffThreadView, "staffReplyComponents").mockImplementation(
        mockStaffReplyComponents
      );

      // Mock UserThreadView.staffMessage
      spyOn(UserThreadView, "staffMessage").mockResolvedValue({
        content: "Formatted message with attachments",
        files: [
          "https://cdn.discord.com/attachments/thread/0-document.pdf",
          "https://cdn.discord.com/attachments/thread/1-image.png",
        ],
      });

      await service.relayStaffMessageToUser(
        threadId,
        userId,
        guild,
        msg,
        options
      );

      // Verify downloadAttachments was called with original attachments
      expect(util.downloadAttachments).toHaveBeenCalledWith(
        msg.attachments,
        expect.any(Number)
      );

      // Verify StaffThreadView.staffReplyComponents received attachments with proper names
      expect(StaffThreadView.staffReplyComponents).toHaveBeenCalledWith(
        expect.objectContaining({
          attachments: [
            { name: "0-document.pdf", url: "DUMMY" },
            { name: "1-image.png", url: "DUMMY" },
          ],
        }),
        expect.any(Map), // emoji map
        options
      );

      // Verify staff thread message was folded with downloaded files
      expect(toolbarService.relay).toHaveBeenCalledWith(
        threadId,
        expect.objectContaining({
          files: mockDownloadedAttachments,
        })
      );

      // Verify extractComponentImages was called on the staff thread message
      expect(util.extractComponentImages).toHaveBeenCalledWith(
        staffThreadMessage
      );

      // Verify UserThreadView.staffMessage received message with extracted attachment URLs
      expect(UserThreadView.staffMessage).toHaveBeenCalledWith(
        guild,
        expect.objectContaining({
          attachments: [
            {
              id: "extracted-0",
              name: "document.pdf", // Original name preserved for user
              url: "https://cdn.discord.com/attachments/thread/0-document.pdf",
            },
            {
              id: "extracted-1",
              name: "image.png", // Original name preserved for user
              url: "https://cdn.discord.com/attachments/thread/1-image.png",
            },
          ],
        }),
        options
      );

      // Verify user received the formatted message
      expect(user.send).toHaveBeenCalledWith({
        content: "Formatted message with attachments",
        files: [
          "https://cdn.discord.com/attachments/thread/0-document.pdf",
          "https://cdn.discord.com/attachments/thread/1-image.png",
        ],
      });
    });

    it("persists the staff message with dmFailed when the user has DMs blocked, so a later toolbar strip stays faithful", async () => {
      const threadId = randomSnowflakeID();
      const userId = randomSnowflakeID();
      const guild = {} as UserThreadViewGuild;
      const options = { anonymous: false, plainText: false, snippet: false };

      const msg: StaffToUserMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "Staff#1234",
          displayName: "Staff",
          displayAvatarURL: () => "https://example.com/staff-avatar.png",
        },
        content: "Hello, user!",
        attachments: [],
        stickers: [],
        createdTimestamp: Date.now(),
      };

      const user = {
        id: userId,
        send: mock().mockRejectedValue(
          new DiscordAPIError(
            {
              code: RESTJSONErrorCodes.CannotSendMessagesToThisUser,
              message: "Cannot send messages to this user",
            },
            RESTJSONErrorCodes.CannotSendMessagesToThisUser,
            403,
            "POST",
            "url",
            {}
          )
        ),
      } as unknown as User;

      const threadStaffMessage = {
        id: "staff-thread-message-id",
        edit: mock().mockResolvedValue(undefined),
        attachments: { values: () => [] },
        stickers: [],
      };
      toolbarService.relay.mockResolvedValue(threadStaffMessage);

      const staffThreadChannel = {
        send: mock().mockResolvedValue({ id: "error-message-id" }),
        isSendable: mock().mockReturnValue(true),
      } as unknown as TextChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(staffThreadChannel);
      spyOn(client.users, "fetch").mockResolvedValue(user);
      spyOn(util, "downloadAttachments").mockResolvedValue([]);
      spyOn(util, "extractComponentImages").mockReturnValue({
        attachmentUrls: [],
        stickers: [],
      });
      spyOn(StaffThreadView, "staffReplyComponents").mockReturnValue([]);

      await service.relayStaffMessageToUser(threadId, userId, guild, msg, options);

      expect(messageRepository.saveMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId,
          messageId: "staff-thread-message-id",
          isStaff: true,
          staffRelayedMessageId: null,
          content: msg.content,
        })
      );
      expect(messageRepository.setDmFailed).toHaveBeenCalledWith(
        "staff-thread-message-id",
        true
      );
      expect(toolbarService.reapplyIfBearer).toHaveBeenCalledWith(
        threadId,
        "staff-thread-message-id",
        expect.objectContaining({ components: [] })
      );
      expect(threadStaffMessage.edit).toHaveBeenCalled();
    });

    it("handles no-mutual-guilds (50278) as undeliverable: persists dmFailed, sends a reason-specific notice, bumps the toolbar, no throw", async () => {
      const threadId = randomSnowflakeID();
      const userId = randomSnowflakeID();
      const guild = {} as UserThreadViewGuild;
      const options = { anonymous: false, plainText: false, snippet: false };

      const msg: StaffToUserMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "Staff#1234",
          displayName: "Staff",
          displayAvatarURL: () => "https://example.com/staff-avatar.png",
        },
        content: "Hello, user!",
        attachments: [],
        stickers: [],
        createdTimestamp: Date.now(),
      };

      const user = {
        id: userId,
        send: mock().mockRejectedValue(
          new DiscordAPIError(
            {
              code: CANNOT_SEND_MESSAGES_NO_MUTUAL_GUILDS,
              message:
                "Cannot send messages to this user due to having no mutual guilds",
            },
            CANNOT_SEND_MESSAGES_NO_MUTUAL_GUILDS,
            400,
            "POST",
            "url",
            {}
          )
        ),
      } as unknown as User;

      const threadStaffMessage = {
        id: "staff-thread-message-id",
        edit: mock().mockResolvedValue(undefined),
        attachments: { values: () => [] },
        stickers: [],
      };
      toolbarService.relay.mockResolvedValue(threadStaffMessage);

      const staffThreadChannel = {
        send: mock().mockResolvedValue({ id: "error-message-id" }),
        isSendable: mock().mockReturnValue(true),
      } as unknown as TextChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(staffThreadChannel);
      spyOn(client.users, "fetch").mockResolvedValue(user);
      spyOn(util, "downloadAttachments").mockResolvedValue([]);
      spyOn(util, "extractComponentImages").mockReturnValue({
        attachmentUrls: [],
        stickers: [],
      });
      spyOn(StaffThreadView, "staffReplyComponents").mockReturnValue([]);
      const noticeSpy = spyOn(StaffThreadView, "userDMsDisabledError");

      try {
        await service.relayStaffMessageToUser(threadId, userId, guild, msg, options);

        expect(messageRepository.saveMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId,
            messageId: "staff-thread-message-id",
            isStaff: true,
            staffRelayedMessageId: null,
          })
        );
        expect(messageRepository.setDmFailed).toHaveBeenCalledWith(
          "staff-thread-message-id",
          true
        );
        expect(threadStaffMessage.edit).toHaveBeenCalled();
        expect(noticeSpy).toHaveBeenCalledWith("no_mutual_guilds");
        expect(staffThreadChannel.send).toHaveBeenCalledWith(
          expect.objectContaining({
            reply: { messageReference: "staff-thread-message-id" },
          })
        );
        expect(toolbarService.bumpToBottom).toHaveBeenCalledWith(threadId);

        // The bump strips the old bearer from its row, so the row must be
        // marked failed first; the notice must land before the bump.
        const bumpOrder = toolbarService.bumpToBottom.mock.invocationCallOrder[0];
        expect(
          messageRepository.setDmFailed.mock.invocationCallOrder[0]
        ).toBeLessThan(bumpOrder);
        expect(
          (staffThreadChannel.send as any).mock.invocationCallOrder[0]
        ).toBeLessThan(bumpOrder);
      } finally {
        noticeSpy.mockRestore();
      }
    });

    it("persists and re-renders the staff message as failed on a non-DM send error, then rethrows", async () => {
      const threadId = randomSnowflakeID();
      const userId = randomSnowflakeID();
      const guild = {} as UserThreadViewGuild;
      const options = { anonymous: false, plainText: false, snippet: false };

      const msg: StaffToUserMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "Staff#1234",
          displayName: "Staff",
          displayAvatarURL: () => "https://example.com/staff-avatar.png",
        },
        content: "Hello, user!",
        attachments: [],
        stickers: [],
        createdTimestamp: Date.now(),
      };

      const sendError = new DiscordAPIError(
        { code: RESTJSONErrorCodes.MaximumActiveThreads, message: "other" },
        RESTJSONErrorCodes.MaximumActiveThreads,
        400,
        "POST",
        "url",
        {}
      );
      const user = {
        id: userId,
        send: mock().mockRejectedValue(sendError),
      } as unknown as User;

      const threadStaffMessage = {
        id: "staff-thread-message-id",
        edit: mock().mockResolvedValue(undefined),
        attachments: { values: () => [] },
        stickers: [],
      };
      toolbarService.relay.mockResolvedValue(threadStaffMessage);

      const staffThreadChannel = {
        send: mock().mockResolvedValue({ id: "error-message-id" }),
        isSendable: mock().mockReturnValue(true),
      } as unknown as TextChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(staffThreadChannel);
      spyOn(client.users, "fetch").mockResolvedValue(user);
      spyOn(util, "downloadAttachments").mockResolvedValue([]);
      spyOn(util, "extractComponentImages").mockReturnValue({
        attachmentUrls: [],
        stickers: [],
      });
      const componentsSpy = spyOn(
        StaffThreadView,
        "staffReplyComponents"
      ).mockReturnValue([]);

      await expect(
        service.relayStaffMessageToUser(threadId, userId, guild, msg, options)
      ).rejects.toBe(sendError);

      expect(messageRepository.saveMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: "staff-thread-message-id",
          isStaff: true,
          staffRelayedMessageId: null,
        })
      );
      expect(messageRepository.setDmFailed).toHaveBeenCalledWith(
        "staff-thread-message-id",
        true
      );
      expect(componentsSpy).toHaveBeenCalledWith(msg, expect.any(Map), options, {
        failed: true,
      });
      expect(toolbarService.reapplyIfBearer).toHaveBeenCalledWith(
        threadId,
        "staff-thread-message-id",
        expect.objectContaining({ components: [] })
      );
      expect(threadStaffMessage.edit).toHaveBeenCalled();
      // Callers report the error themselves; no DM-blocked notice here.
      expect(staffThreadChannel.send).not.toHaveBeenCalled();
    });

    it("still edits the staff message as failed when persisting the row throws", async () => {
      const threadId = randomSnowflakeID();
      const userId = randomSnowflakeID();
      const guild = {} as UserThreadViewGuild;
      const options = { anonymous: false, plainText: false, snippet: false };

      const msg: StaffToUserMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "Staff#1234",
          displayName: "Staff",
          displayAvatarURL: () => "https://example.com/staff-avatar.png",
        },
        content: "Hello, user!",
        attachments: [],
        stickers: [],
        createdTimestamp: Date.now(),
      };

      const user = {
        id: userId,
        send: mock().mockRejectedValue(
          new DiscordAPIError(
            {
              code: RESTJSONErrorCodes.CannotSendMessagesToThisUser,
              message: "Cannot send messages to this user",
            },
            RESTJSONErrorCodes.CannotSendMessagesToThisUser,
            403,
            "POST",
            "url",
            {}
          )
        ),
      } as unknown as User;

      const threadStaffMessage = {
        id: "staff-thread-message-id",
        edit: mock().mockResolvedValue(undefined),
        attachments: { values: () => [] },
        stickers: [],
      };
      toolbarService.relay.mockResolvedValue(threadStaffMessage);
      messageRepository.saveMessage.mockRejectedValue(new Error("db down"));

      const staffThreadChannel = {
        send: mock().mockResolvedValue({ id: "error-message-id" }),
        isSendable: mock().mockReturnValue(true),
      } as unknown as TextChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(staffThreadChannel);
      spyOn(client.users, "fetch").mockResolvedValue(user);
      spyOn(util, "downloadAttachments").mockResolvedValue([]);
      spyOn(util, "extractComponentImages").mockReturnValue({
        attachmentUrls: [],
        stickers: [],
      });
      spyOn(StaffThreadView, "staffReplyComponents").mockReturnValue([]);

      await service.relayStaffMessageToUser(threadId, userId, guild, msg, options);

      expect(threadStaffMessage.edit).toHaveBeenCalled();
    });

    it("returns normally and records dm_blocked when the toolbar bump throws in the handled path", async () => {
      const threadId = randomSnowflakeID();
      const userId = randomSnowflakeID();
      const guild = {} as UserThreadViewGuild;
      const options = { anonymous: false, plainText: false, snippet: false };

      const msg: StaffToUserMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "Staff#1234",
          displayName: "Staff",
          displayAvatarURL: () => "https://example.com/staff-avatar.png",
        },
        content: "Hello, user!",
        attachments: [],
        stickers: [],
        createdTimestamp: Date.now(),
      };

      const user = {
        id: userId,
        send: mock().mockRejectedValue(
          new DiscordAPIError(
            {
              code: CANNOT_SEND_MESSAGES_NO_MUTUAL_GUILDS,
              message: "no mutual guilds",
            },
            CANNOT_SEND_MESSAGES_NO_MUTUAL_GUILDS,
            400,
            "POST",
            "url",
            {}
          )
        ),
      } as unknown as User;

      const threadStaffMessage = {
        id: "staff-thread-message-id",
        edit: mock().mockResolvedValue(undefined),
        attachments: { values: () => [] },
        stickers: [],
      };
      toolbarService.relay.mockResolvedValue(threadStaffMessage);
      toolbarService.bumpToBottom.mockRejectedValue(new Error("bump failed"));

      const staffThreadChannel = {
        send: mock().mockRejectedValue(new Error("notice failed")),
        isSendable: mock().mockReturnValue(true),
      } as unknown as TextChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(staffThreadChannel);
      spyOn(client.users, "fetch").mockResolvedValue(user);
      spyOn(util, "downloadAttachments").mockResolvedValue([]);
      spyOn(util, "extractComponentImages").mockReturnValue({
        attachmentUrls: [],
        stickers: [],
      });
      spyOn(StaffThreadView, "staffReplyComponents").mockReturnValue([]);
      const metricSpy = spyOn(metrics, "recordMessageRelay");

      try {
        await service.relayStaffMessageToUser(
          threadId,
          userId,
          guild,
          msg,
          options
        );

        expect(toolbarService.bumpToBottom).toHaveBeenCalledWith(threadId);
        expect(metricSpy).toHaveBeenCalledTimes(1);
        expect(metricSpy).toHaveBeenCalledWith(
          "staff_to_user",
          "failure",
          "dm_blocked"
        );
      } finally {
        metricSpy.mockRestore();
      }
    });
  });

  describe("editStaffMessage", () => {
    it("persists the new content and editor, and routes the thread edit through reapplyIfBearer", async () => {
      const threadId = randomSnowflakeID();
      const userId = randomSnowflakeID();
      const staffViewMessageId = randomSnowflakeID();
      const guild = {} as UserThreadViewGuild;

      const msg: StaffToUserMessage = {
        id: randomSnowflakeID(),
        author: {
          id: randomSnowflakeID(),
          username: "Staff#1234",
          displayName: "Staff",
          displayAvatarURL: () => "https://example.com/staff-avatar.png",
        },
        content: "Updated content",
        attachments: [],
        stickers: [],
        forwarded: false,
        createdTimestamp: Date.now(),
      };

      const messageData = {
        isUser: () => false,
        isStaff: () => true,
        threadId,
        messageId: staffViewMessageId,
        authorId: msg.author.id,
        staffRelayedMessageId: "user-dm-message-id",
        isAnonymous: false,
        isPlainText: false,
        isSnippet: false,
      };
      messageRepository.getByThreadMessageId.mockResolvedValue(messageData);

      const originalMessage = {
        attachments: { values: () => [] },
        stickers: [],
      };
      const dmMessagesEdit = mock().mockResolvedValue(undefined);
      const threadChannel = {
        isThread: mock().mockReturnValue(true),
        messages: {
          fetch: mock().mockResolvedValue(originalMessage),
          edit: mock().mockResolvedValue(undefined),
        },
      } as unknown as TextChannel;

      const dmUser = {
        createDM: mock().mockResolvedValue({
          messages: { edit: dmMessagesEdit },
        }),
      } as unknown as User;

      spyOn(client.channels, "fetch").mockResolvedValue(threadChannel);
      spyOn(client.users, "fetch").mockResolvedValue(dmUser);
      spyOn(util, "extractComponentImages").mockReturnValue({
        attachmentUrls: [],
        stickers: [],
      });
      spyOn(StaffThreadView, "staffReplyComponents").mockReturnValue([]);
      spyOn(UserThreadView, "staffMessage").mockResolvedValue({
        content: "Updated content",
      });

      const result = await service.editStaffMessage(
        staffViewMessageId,
        userId,
        guild,
        msg
      );

      expect(result.ok).toBe(true);
      expect(messageRepository.updateStaffMessageContent).toHaveBeenCalledWith(
        staffViewMessageId,
        "Updated content",
        msg.author.id
      );
      expect(toolbarService.reapplyIfBearer).toHaveBeenCalledWith(
        threadId,
        staffViewMessageId,
        expect.objectContaining({ components: [] })
      );
      expect(threadChannel.messages.edit).toHaveBeenCalledWith(
        staffViewMessageId,
        expect.objectContaining({ components: [] })
      );
    });

    it("refuses to edit a user message", async () => {
      const userId = randomSnowflakeID();
      const staffViewMessageId = randomSnowflakeID();
      const guild = {} as UserThreadViewGuild;
      const msg = { author: { id: "x" }, content: "y" } as StaffToUserMessage;

      messageRepository.getByThreadMessageId.mockResolvedValue({
        isUser: () => true,
        messageId: staffViewMessageId,
      });
      spyOn(client.users, "fetch").mockResolvedValue({} as User);

      const result = await service.editStaffMessage(
        staffViewMessageId,
        userId,
        guild,
        msg
      );

      expect(result.ok).toBe(false);
      expect(messageRepository.updateStaffMessageContent).not.toHaveBeenCalled();
    });
  });

  describe("missing message rows", () => {
    it("returns ok:false instead of throwing when editing a message with no row", async () => {
      messageRepository.getByThreadMessageId.mockResolvedValue(null);
      spyOn(client.users, "fetch").mockResolvedValue({} as User);

      const result = await service.editStaffMessage(
        randomSnowflakeID(),
        randomSnowflakeID(),
        {} as UserThreadViewGuild,
        { author: { id: "x" }, content: "y" } as StaffToUserMessage
      );

      expect(result).toEqual({
        ok: false,
        message:
          "You can only edit staff messages. Make sure to reply to the staff message you want to edit.",
      });
      expect(messageRepository.updateStaffMessageContent).not.toHaveBeenCalled();
    });

    it("returns ok:false instead of throwing when deleting a message with no row", async () => {
      messageRepository.getByThreadMessageId.mockResolvedValue(null);
      spyOn(client.users, "fetch").mockResolvedValue({} as User);

      const result = await service.deleteStaffMessage(
        randomSnowflakeID(),
        randomSnowflakeID(),
        randomSnowflakeID()
      );

      expect(result).toEqual({
        ok: false,
        message:
          "You can only delete staff messages. Make sure to reply to the staff message you want to delete.",
      });
    });
  });

  describe("sendInitialMessageToUser", () => {
    it("should send initial message to user", async () => {
      const userId = randomSnowflakeID();
      const initialMessage = "Welcome to modmail!";

      const user = {
        send: mock(),
      } as unknown as User;

      const guild = {
        id: guildId,
      } as unknown as Guild;

      spyOn(client.users, "fetch").mockResolvedValue(user);
      spyOn(client.guilds.cache, "get").mockReturnValue(guild);
      spyOn(UserThreadView, "initialMessage").mockReturnValue({
        content: initialMessage,
      });

      const result = await service.sendInitialMessageToUser(userId);

      expect(client.users.fetch).toHaveBeenCalledWith(userId);
      expect(client.guilds.cache.get).toHaveBeenCalledWith(guildId);

      expect(UserThreadView.initialMessage).lastCalledWith(
        guild,
        initialMessage
      );
      expect(user.send).toHaveBeenCalledWith({
        content: initialMessage,
      });
      expect(result).toBe(initialMessage);
    });

    it("should throw if guild not found", async () => {
      const userId = randomSnowflakeID();

      const user = {
        send: mock(),
      } as unknown as User;

      spyOn(client.users, "fetch").mockResolvedValue(user);
      spyOn(client.guilds.cache, "get").mockReturnValue(undefined);

      expect(service.sendInitialMessageToUser(userId)).rejects.toThrow(
        `Guild not found: ${guildId}`
      );
    });

    it("should throw if error occurs", async () => {
      const userId = randomSnowflakeID();

      spyOn(client.users, "fetch").mockRejectedValue(
        new Error("User not found")
      );

      expect(service.sendInitialMessageToUser(userId)).rejects.toThrow(
        "User not found"
      );
    });
  });

  describe("sendInitialMessageToStaff", () => {
    it("sends a plain message, not a relay -- this system message has no DB row to strip from", async () => {
      const channelId = randomSnowflakeID();
      const channel = {
        send: mock().mockResolvedValue({ id: "system-message-id" }),
        isSendable: mock().mockReturnValue(true),
      } as unknown as TextChannel;
      spyOn(client.channels, "fetch").mockResolvedValue(channel);

      await service.sendInitialMessageToStaff(channelId, "Welcome to modmail!");

      expect(client.channels.fetch).toHaveBeenCalledWith(channelId);
      expect(channel.send).toHaveBeenCalledWith(
        expect.objectContaining({
          flags: MessageFlags.IsComponentsV2,
        })
      );
      expect(toolbarService.relay).not.toHaveBeenCalled();
    });
  });
});
