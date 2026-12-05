import {
  Client,
  ChannelType,
  TextChannel,
  ThreadChannel,
  SnowflakeUtil,
  ForumChannel,
  type ForumThreadChannel,
  Guild,
  User,
  type GuildForumTag,
  Collection,
  DiscordAPIError,
  RESTJSONErrorCodes,
  ThreadAutoArchiveDuration,
  type Snowflake,
} from "discord.js";
import { ThreadService } from "../../services/ThreadService";
import { ThreadRepository } from "../../repositories/thread.repository";
import { Thread } from "../../models/thread.model";
import { StaffThreadView } from "../../views/StaffThreadView";
import { getLogger } from "utils/logger";
import type { BotEmojiRepository } from "repositories/botEmoji.repository";

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { getDb } from "database/db";
import { randomSnowflakeID } from "tests/utils/snowflake";
import { mockThread } from "tests/models/thread.model.mock.test";
import type { BotConfig } from "models/botConfig.model";
import type { RuntimeConfig } from "models/runtimeConfig.model";
import * as mutualServersUtil from "utils/mutualServers";

// Mock dependencies
const mockThreadRepository = {
  getOpenThreadByUserID: mock(),
  getThreadByChannelId: mock(),
  getLatestThreadsByUserId: mock(),
  createThread: mock(),
  closeThread: mock(),
  getOpenThreads: mock(),
};

const mockRuntimeConfigRepository = {
  getConfig: mock(),
  setConfig: mock(),
};

const mockEmojiRepository = {
  logger: { info: mock(), error: mock(), debug: mock(), warn: mock() },
  getEmoji: mock(),
  getEmojis: mock(),
  saveEmoji: mock(),
  getEmojiMap: mock(),
};

const mockToolbarService = {
  send: mock(),
  close: mock(),
};

describe("ThreadService", () => {
  afterEach(() => {
    mock.restore();
  });

  let client: Client;
  let threadService: ThreadService;
  let config: BotConfig;

  let guildMock: Guild;

  beforeEach(() => {
    // Reset shared repository mocks between tests so call history doesn't bleed
    mockThreadRepository.getOpenThreadByUserID.mockReset();
    mockThreadRepository.getThreadByChannelId.mockReset();
    mockThreadRepository.getLatestThreadsByUserId.mockReset();
    mockThreadRepository.createThread.mockReset();
    mockThreadRepository.closeThread.mockReset();
    mockThreadRepository.getOpenThreads.mockReset();
    mockRuntimeConfigRepository.getConfig.mockReset();
    mockRuntimeConfigRepository.setConfig.mockReset();
    mockToolbarService.send.mockReset();
    mockToolbarService.close.mockReset();

    config = {
      guildId: randomSnowflakeID(),
    } as unknown as BotConfig;

    client = {
      channels: {
        fetch: mock(),
      },
      guilds: {
        cache: {
          get: mock(),
          values: mock(() => []),
        },
      },
      users: {
        fetch: mock(),
      },
    } as unknown as Client;

    guildMock = {
      members: {
        fetch: mock(() => Promise.resolve(123)),
      },
    } as unknown as Guild;

    threadService = new ThreadService(
      config,
      client,
      mockRuntimeConfigRepository,
      mockThreadRepository,
      mockEmojiRepository as unknown as BotEmojiRepository,
      mockToolbarService
    );
  });

  describe("getOpenTagId", () => {
    it("should return the open tag ID from runtime config", async () => {
      const runtimeConfig = {
        openTagId: "openTagId123",
        forumChannelId: randomSnowflakeID(),
      } as RuntimeConfig;

      const mockForumChannel = {
        type: ChannelType.GuildForum,
        availableTags: [{ name: "Open", id: "openTagId123" }],
      } as unknown as ForumChannel;

      mockRuntimeConfigRepository.getConfig.mockResolvedValue(runtimeConfig);
      spyOn(client.channels, "fetch").mockResolvedValue(mockForumChannel);

      const result = await threadService.getOpenTagId();

      expect(result).toBe("openTagId123");
      expect(mockRuntimeConfigRepository.getConfig).toHaveBeenCalledWith(
        config.guildId
      );
    });

    it("should throw if forumChannelId is not set in runtime config", async () => {
      const runtimeConfig = {
        openTagId: null,
        forumChannelId: null,
      } as RuntimeConfig;

      mockRuntimeConfigRepository.getConfig.mockResolvedValue(runtimeConfig);

      await expect(threadService.getOpenTagId()).rejects.toThrow(
        `Not initialized yet: Forum channel ID not set in runtime config: ${config.guildId}`
      );
    });

    it("should create a new Open tag if none exists", async () => {
      const forumChannelId = randomSnowflakeID();
      const newTagId = randomSnowflakeID();
      const runtimeConfig = {
        openTagId: null,
        forumChannelId,
      } as RuntimeConfig;

      mockRuntimeConfigRepository.getConfig.mockResolvedValue(runtimeConfig);

      // Mock forum channel with no existing Open tag
      const mockForumChannel = {
        type: ChannelType.GuildForum,
        availableTags: [],
        setAvailableTags: mock().mockResolvedValue({
          availableTags: [{ name: "Open", id: newTagId }],
        }),
      } as unknown as ForumChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(mockForumChannel);
      mockRuntimeConfigRepository.setConfig.mockResolvedValue(
        {} as RuntimeConfig
      );

      const result = await threadService.getOpenTagId();

      expect(result).toBe(newTagId);
      expect(mockForumChannel.setAvailableTags).toHaveBeenCalled();
      expect(mockRuntimeConfigRepository.setConfig).toHaveBeenCalledWith(
        config.guildId,
        { openTagId: newTagId }
      );
    });

    it("should find and return existing Open tag ID from forum channel", async () => {
      const forumChannelId = randomSnowflakeID();
      const existingTagId = randomSnowflakeID();
      const runtimeConfig = {
        openTagId: null,
        forumChannelId,
      } as RuntimeConfig;

      mockRuntimeConfigRepository.getConfig.mockResolvedValue(runtimeConfig);

      // Mock forum channel fetch with existing Open tag
      const mockForumChannel = {
        type: ChannelType.GuildForum,
        availableTags: [{ name: "Open", id: existingTagId }],
      } as unknown as ForumChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(mockForumChannel);
      mockRuntimeConfigRepository.setConfig.mockResolvedValue(
        {} as RuntimeConfig
      );

      const result = await threadService.getOpenTagId();

      expect(result).toBe(existingTagId);
      expect(client.channels.fetch).toHaveBeenCalledWith(forumChannelId);
      expect(mockRuntimeConfigRepository.setConfig).toHaveBeenCalledWith(
        config.guildId,
        { openTagId: existingTagId }
      );
    });

    it("should handle invalid forum channel", async () => {
      const forumChannelId = randomSnowflakeID();
      const runtimeConfig = {
        openTagId: null,
        forumChannelId,
      } as RuntimeConfig;

      mockRuntimeConfigRepository.getConfig.mockResolvedValue(runtimeConfig);

      // Mock invalid channel type
      const invalidChannel = {
        type: ChannelType.GuildText,
      } as unknown as TextChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(invalidChannel);

      await expect(threadService.getOpenTagId()).rejects.toThrow(
        `Invalid forum channel: ${forumChannelId} (${ChannelType.GuildText})`
      );
    });
  });

  describe("getClosedTagId", () => {
    it("should return the closed tag ID from runtime config", async () => {
      const runtimeConfig = {
        closedTagId: "closedTagId123",
        forumChannelId: randomSnowflakeID(),
      } as RuntimeConfig;

      const mockForumChannel = {
        type: ChannelType.GuildForum,
        availableTags: [{ name: "Closed", id: "closedTagId123" }],
      } as unknown as ForumChannel;

      mockRuntimeConfigRepository.getConfig.mockResolvedValue(runtimeConfig);
      spyOn(client.channels, "fetch").mockResolvedValue(mockForumChannel);

      const result = await threadService.getClosedTagId();

      expect(result).toBe("closedTagId123");
      expect(mockRuntimeConfigRepository.getConfig).toHaveBeenCalledWith(
        config.guildId
      );
    });

    it("should find and return existing Closed tag ID from forum channel", async () => {
      const forumChannelId = randomSnowflakeID();
      const existingTagId = randomSnowflakeID();
      const runtimeConfig = {
        closedTagId: null,
        forumChannelId,
      } as RuntimeConfig;

      mockRuntimeConfigRepository.getConfig.mockResolvedValue(runtimeConfig);

      // Mock forum channel fetch with existing Closed tag
      const mockForumChannel = {
        type: ChannelType.GuildForum,
        availableTags: [{ name: "Closed", id: existingTagId }],
      } as unknown as ForumChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(mockForumChannel);
      mockRuntimeConfigRepository.setConfig.mockResolvedValue(
        {} as RuntimeConfig
      );

      const result = await threadService.getClosedTagId();

      expect(result).toBe(existingTagId);
      expect(client.channels.fetch).toHaveBeenCalledWith(forumChannelId);
      expect(mockRuntimeConfigRepository.setConfig).toHaveBeenCalledWith(
        config.guildId,
        { closedTagId: existingTagId }
      );
    });

    it("should create a new Closed tag if none exists", async () => {
      const forumChannelId = randomSnowflakeID();
      const newTagId = randomSnowflakeID();
      const runtimeConfig = {
        closedTagId: null,
        forumChannelId,
      } as RuntimeConfig;

      mockRuntimeConfigRepository.getConfig.mockResolvedValue(runtimeConfig);

      // Mock forum channel with no existing Closed tag
      const mockForumChannel = {
        type: ChannelType.GuildForum,
        availableTags: [],
        setAvailableTags: mock().mockResolvedValue({
          availableTags: [{ name: "Closed", id: newTagId }],
        }),
      } as unknown as ForumChannel;

      spyOn(client.channels, "fetch").mockResolvedValue(mockForumChannel);
      mockRuntimeConfigRepository.setConfig.mockResolvedValue(
        {} as RuntimeConfig
      );

      const result = await threadService.getClosedTagId();

      expect(result).toBe(newTagId);
      expect(mockForumChannel.setAvailableTags).toHaveBeenCalled();
      expect(mockRuntimeConfigRepository.setConfig).toHaveBeenCalledWith(
        config.guildId,
        { closedTagId: newTagId }
      );
    });
  });

  describe("reopenIfOpen", () => {
    it("reopens an archived, unlocked modmail thread with an open database record", async () => {
      const forumChannelId = randomSnowflakeID();
      const thread = mockThread();
      const setArchived = mock().mockResolvedValue(undefined);
      const channel = {
        id: thread.channelId,
        parentId: forumChannelId,
        archived: true,
        locked: false,
        setArchived,
      } as unknown as ForumThreadChannel;

      mockRuntimeConfigRepository.getConfig.mockResolvedValue({
        forumChannelId,
      } as RuntimeConfig);
      mockThreadRepository.getThreadByChannelId.mockResolvedValue(thread);

      await expect(threadService.reopenIfOpen(channel)).resolves.toBe(true);
      expect(setArchived).toHaveBeenCalledWith(
        false,
        "Reopening database-open modmail thread"
      );
    });

    it("does not reopen locked, closed, active, or unrelated threads", async () => {
      const forumChannelId = randomSnowflakeID();
      const setArchived = mock().mockResolvedValue(undefined);
      mockRuntimeConfigRepository.getConfig.mockResolvedValue({
        forumChannelId,
      } as RuntimeConfig);

      const states = [
        { id: randomSnowflakeID(), parentId: forumChannelId, archived: true, locked: true },
        { id: randomSnowflakeID(), parentId: forumChannelId, archived: false, locked: false },
        { id: randomSnowflakeID(), parentId: randomSnowflakeID(), archived: true, locked: false },
      ];

      for (const state of states) {
        await expect(
          threadService.reopenIfOpen({ ...state, setArchived } as unknown as ForumThreadChannel)
        ).resolves.toBe(false);
      }

      mockThreadRepository.getThreadByChannelId.mockResolvedValue(mockThread({ closed: true }));
      await expect(
        threadService.reopenIfOpen({
          id: randomSnowflakeID(),
          parentId: forumChannelId,
          archived: true,
          locked: false,
          setArchived,
        } as unknown as ForumThreadChannel)
      ).resolves.toBe(false);
      expect(setArchived).not.toHaveBeenCalled();
    });
  });

  describe("recoverOpenThreads", () => {
    it("reopens archived unlocked threads and continues after an individual fetch failure", async () => {
      const forumChannelId = randomSnowflakeID();
      const recoverableThread = mockThread();
      const lockedThread = mockThread();
      const failedThread = mockThread();
      const setArchived = mock().mockResolvedValue(undefined);

      mockThreadRepository.getOpenThreads.mockResolvedValue([
        recoverableThread,
        lockedThread,
        failedThread,
      ]);
      mockRuntimeConfigRepository.getConfig.mockResolvedValue({
        forumChannelId,
      } as RuntimeConfig);
      spyOn(client.channels, "fetch").mockImplementation((async (id: string) => {
        if (id === failedThread.channelId) {
          return Promise.reject(new Error("Unknown Channel"));
        }
        return Promise.resolve({
          isThread: () => true,
          parentId: forumChannelId,
          archived: true,
          locked: id === lockedThread.channelId,
          setArchived,
        } as unknown as ForumThreadChannel);
      }) as any);

      await expect(threadService.recoverOpenThreads()).resolves.toBeUndefined();
      expect(setArchived).toHaveBeenCalledTimes(1);
      expect(setArchived).toHaveBeenCalledWith(
        false,
        "Reopening database-open modmail thread after bot startup"
      );
    });
  });

  describe("getOrCreateThread", () => {
    it("should return an existing thread if found", async () => {
      const username = "testuser";
      const existingThread = mockThread();
      const userId = existingThread.userId;

      // Mock guild and channel fetch for thread validation
      spyOn(client.guilds.cache, "get").mockReturnValue(guildMock);
      guildMock.channels = { fetch: mock(() => Promise.resolve({ isThread: () => true, archived: false, locked: false })) } as any;

      mockThreadRepository.getOpenThreadByUserID.mockResolvedValue(
        existingThread
      );

      const { thread, isNew } = await threadService.getOrCreateThread(
        userId,
        username
      );

      expect(isNew).toBe(false);
      expect(thread).toBe(existingThread);
      expect(mockThreadRepository.getOpenThreadByUserID).toHaveBeenCalledWith(
        userId
      );
    });

    it("should create a new thread if none exists", async () => {
      const username = "testuser";
      const newThread = mockThread();
      const userId = newThread.userId;

      mockThreadRepository.getOpenThreadByUserID.mockResolvedValue(null);
      spyOn(threadService as any, "createNewThread").mockResolvedValue(
        newThread
      );

      const { thread, isNew } = await threadService.getOrCreateThread(
        userId,
        username
      );

      expect(isNew).toBe(true);
      expect(thread).toBe(newThread);
      expect(mockThreadRepository.getOpenThreadByUserID).toHaveBeenCalledWith(
        userId
      );
      expect(threadService["createNewThread"]).toHaveBeenCalledWith(
        userId,
        username,
        undefined
      );
    });

    it("should handle concurrent thread creation requests (race condition)", async () => {
      const username = "testuser";
      const userId = randomSnowflakeID();
      const newThread = mockThread({ userId });

      // Mock the repository to return null initially (no existing thread)
      mockThreadRepository.getOpenThreadByUserID.mockResolvedValue(null);
      
      // Mock createNewThread to simulate a slow operation
      const createNewThreadSpy = spyOn(threadService as any, "createNewThread")
        .mockImplementation(() => {
          return new Promise((resolve) => {
            setTimeout(() => resolve(newThread), 50); // 50ms delay
          });
        });

      // Simulate two concurrent DM requests
      const promise1 = threadService.getOrCreateThread(userId, username);
      const promise2 = threadService.getOrCreateThread(userId, username);

      // Both should resolve to the same result
      const [result1, result2] = await Promise.all([promise1, promise2]);

      // Verify both calls get the same thread
      expect(result1.thread).toBe(result2.thread);
      expect(result1.thread.channelId).toBe(newThread.channelId);
      expect(result2.thread.channelId).toBe(newThread.channelId);
      
      // Verify only the first request gets isNew: true
      expect(result1.isNew).toBe(true);
      expect(result2.isNew).toBe(false);

      // Verify createNewThread was called only once (not twice)
      expect(createNewThreadSpy).toHaveBeenCalledTimes(1);
      expect(createNewThreadSpy).toHaveBeenCalledWith(userId, username, undefined);
    });

    it("should handle concurrent requests when thread already exists", async () => {
      const username = "testuser";
      const existingThread = mockThread();
      const userId = existingThread.userId;

      // Mock guild and channel fetch for thread validation
      spyOn(client.guilds.cache, "get").mockReturnValue(guildMock);
      guildMock.channels = { fetch: mock(() => Promise.resolve({ isThread: () => true, archived: false, locked: false })) } as any;

      // Mock the repository to return existing thread
      mockThreadRepository.getOpenThreadByUserID.mockResolvedValue(existingThread);
      
      // Spy on createNewThread to ensure it's not called
      const createNewThreadSpy = spyOn(threadService as any, "createNewThread");

      // Simulate two concurrent DM requests
      const promise1 = threadService.getOrCreateThread(userId, username);
      const promise2 = threadService.getOrCreateThread(userId, username);

      // Both should resolve to the same existing thread
      const [result1, result2] = await Promise.all([promise1, promise2]);

      // Verify both calls get the same existing thread
      expect(result1.thread).toBe(result2.thread);
      expect(result1.isNew).toBe(false);
      expect(result2.isNew).toBe(false);
      expect(result1.thread.channelId).toBe(existingThread.channelId);
      expect(result2.thread.channelId).toBe(existingThread.channelId);

      // Verify createNewThread was never called
      expect(createNewThreadSpy).not.toHaveBeenCalled();
    });

    it("should create new thread when existing thread is manually deleted", async () => {
      const username = "testuser";
      const existingThread = mockThread();
      const userId = existingThread.userId;
      const newThread = mockThread();

      // Mock guild for thread validation
      spyOn(client.guilds.cache, "get").mockReturnValue(guildMock);
      
      // Mock channel fetch to throw "Unknown Channel" error (deleted thread)
      const channelFetchError = new DiscordAPIError(
        { message: "Unknown Channel", code: RESTJSONErrorCodes.UnknownChannel },
        RESTJSONErrorCodes.UnknownChannel,
        404,
        "GET",
        "test-url",
        {}
      );
      guildMock.channels = { fetch: mock(() => Promise.reject(channelFetchError)) } as any;

      // First call returns existing thread, second call returns null (after it's closed)
      mockThreadRepository.getOpenThreadByUserID
        .mockResolvedValueOnce(existingThread)
        .mockResolvedValueOnce(null);

      // Spy on createNewThread to return new thread
      spyOn(threadService as any, "createNewThread").mockResolvedValue(newThread);

      const { thread, isNew } = await threadService.getOrCreateThread(userId, username);

      // Should return new thread since existing one was deleted
      expect(isNew).toBe(true);
      expect(thread).toBe(newThread);
      
      // Verify existing thread was marked as closed (system close, no specific user)
      expect(mockThreadRepository.closeThread).toHaveBeenCalledWith(existingThread.channelId, "0");
    });

    it("should unarchive and reuse thread when existing Discord thread is auto-archived (not locked)", async () => {
      const username = "testuser";
      const existingThread = mockThread();
      const userId = existingThread.userId;

      const setArchived = mock(() => Promise.resolve());
      spyOn(client.guilds.cache, "get").mockReturnValue(guildMock);
      // Auto-archived (not locked) thread — should be unarchived and reused
      guildMock.channels = {
        fetch: mock(() =>
          Promise.resolve({ isThread: () => true, archived: true, locked: false, setArchived })
        ),
      } as any;

      mockThreadRepository.getOpenThreadByUserID.mockResolvedValue(existingThread);

      const { thread, isNew } = await threadService.getOrCreateThread(userId, username);

      // Should NOT create a new thread — should reuse existing
      expect(isNew).toBe(false);
      expect(thread).toBe(existingThread);
      // Should have unarchived the thread
      expect(setArchived).toHaveBeenCalledWith(false, "Unarchiving for continued modmail conversation");
      // Should NOT have closed the DB record
      expect(mockThreadRepository.closeThread).not.toHaveBeenCalled();
    });

    it("should create new thread when existing Discord thread is locked", async () => {
      const username = "testuser";
      const existingThread = mockThread();
      const userId = existingThread.userId;
      const newThread = mockThread();

      spyOn(client.guilds.cache, "get").mockReturnValue(guildMock);
      // Locked (but not necessarily archived) thread
      guildMock.channels = {
        fetch: mock(() =>
          Promise.resolve({ isThread: () => true, archived: false, locked: true })
        ),
      } as any;

      mockThreadRepository.getOpenThreadByUserID.mockResolvedValue(existingThread);
      spyOn(threadService as any, "createNewThread").mockResolvedValue(newThread);

      const { thread, isNew } = await threadService.getOrCreateThread(userId, username);

      expect(isNew).toBe(true);
      expect(thread).toBe(newThread);
      expect(mockThreadRepository.closeThread).toHaveBeenCalledWith(
        existingThread.channelId,
        "0"
      );
    });

    it("should clean up lock on thread creation failure", async () => {
      const username = "testuser";
      const userId = randomSnowflakeID();
      const error = new Error("Thread creation failed");

      // Mock the repository to return null (no existing thread)
      mockThreadRepository.getOpenThreadByUserID.mockResolvedValue(null);
      
      // Mock createNewThread to throw an error
      const createNewThreadSpy = spyOn(threadService as any, "createNewThread")
        .mockRejectedValue(error);

      // First request should fail
      await expect(threadService.getOrCreateThread(userId, username)).rejects.toThrow("Thread creation failed");

      // Second request should try again (lock should be cleaned up)
      const newThread = mockThread({ userId });
      createNewThreadSpy.mockResolvedValue(newThread);
      
      const result = await threadService.getOrCreateThread(userId, username);
      
      expect(result.thread).toBe(newThread);
      expect(result.isNew).toBe(true);
      
      // Verify createNewThread was called twice (once failed, once succeeded)
      expect(createNewThreadSpy).toHaveBeenCalledTimes(2);
    });

    it("should handle concurrent requests with shared failure", async () => {
      const username = "testuser";
      const userId = randomSnowflakeID();
      const error = new Error("Creation failed");

      // Mock the repository to return null (no existing thread)
      mockThreadRepository.getOpenThreadByUserID.mockResolvedValue(null);
      
      // Mock createNewThread to fail
      const createNewThreadSpy = spyOn(threadService as any, "createNewThread")
        .mockRejectedValue(error);

      // Both concurrent requests should fail with the same error
      const promise1 = threadService.getOrCreateThread(userId, username);
      const promise2 = threadService.getOrCreateThread(userId, username);

      // Both should reject, and we'll collect the results
      const results = await Promise.allSettled([promise1, promise2]);

      // Both should be rejected
      expect(results[0].status).toBe("rejected");
      expect(results[1].status).toBe("rejected");
      
      if (results[0].status === "rejected" && results[1].status === "rejected") {
        expect(results[0].reason.message).toBe("Creation failed");
        expect(results[1].reason.message).toBe("Creation failed");
      }

      // Verify createNewThread was called only once (shared failure)
      expect(createNewThreadSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("createNewThread", () => {
    it("should throw an error if modmail forum channel is not found", async () => {
      const userId = randomSnowflakeID();
      const username = "testuser";
      const forumChannelId = randomSnowflakeID();

      spyOn(client.guilds.cache, "get").mockReturnValue(guildMock);
      mockRuntimeConfigRepository.getConfig.mockResolvedValue({
        forumChannelId,
      } as RuntimeConfig);
      spyOn(client.channels, "fetch").mockResolvedValue(null);

      await expect(
        threadService["createNewThread"](userId, username)
      ).rejects.toThrow(`Modmail forum channel not found: ${forumChannelId}`);
    });

    it("should throw an error if guild is not found", async () => {
      const userId = randomSnowflakeID();
      const username = "testuser";

      spyOn(client.guilds.cache, "get").mockReturnValue(undefined);

      await expect(
        threadService["createNewThread"](userId, username)
      ).rejects.toThrow(`Guild not found: ${config.guildId}`);
    });

    it("should throw an error if modmail forum channel is not a GuildForum", async () => {
      const userId = randomSnowflakeID();
      const username = "testuser";
      const forumChannelId = randomSnowflakeID();
      const invalidChannel = { type: ChannelType.GuildText } as TextChannel;

      spyOn(client.guilds.cache, "get").mockReturnValue(guildMock);
      mockRuntimeConfigRepository.getConfig.mockResolvedValue({
        forumChannelId,
      } as RuntimeConfig);
      spyOn(client.channels, "fetch").mockResolvedValue(invalidChannel);

      await expect(
        threadService["createNewThread"](userId, username)
      ).rejects.toThrow(`Invalid modmail forum channel: ${forumChannelId}`);
    });

    it("should create a new thread and return it", async () => {
      const userId = randomSnowflakeID();
      const username = "testuser";
      const openTagId = randomSnowflakeID();
      const forumChannelId = randomSnowflakeID();

      const modmailForumChannel = {
        type: ChannelType.GuildForum,
        threads: {
          create: mock().mockResolvedValue({
            id: "threadId",
            guildId: "guildId",
          }),
        },
      } as unknown as ForumChannel;

      const mockUser = {
        id: "123",
      } as unknown as User;

      spyOn(client.guilds.cache, "get").mockReturnValue(guildMock);
      mockRuntimeConfigRepository.getConfig.mockResolvedValue({
        forumChannelId,
      } as RuntimeConfig);
      spyOn(client.users, "fetch").mockResolvedValue(mockUser);
      spyOn(client.channels, "fetch").mockResolvedValue(modmailForumChannel);
      spyOn(threadService, "getOpenTagId").mockResolvedValue(openTagId);

      spyOn(mutualServersUtil, "getMutualServers").mockResolvedValue([]);

      spyOn(StaffThreadView, "createThreadOptions").mockReturnValue({
        name: "threadName",
        reason: "reason",
      });
      spyOn(StaffThreadView, "initialThreadMessage").mockReturnValue({
        content: "initialMessage",
      });

      const thread = mockThread();
      mockThreadRepository.createThread.mockResolvedValue(thread);
      mockThreadRepository.getLatestThreadsByUserId.mockResolvedValue([]);

      const result = await threadService["createNewThread"](userId, username);

      expect(result).toBeInstanceOf(Thread);
      expect(mutualServersUtil.getMutualServers).toHaveBeenCalledWith(
        client,
        userId
      );
      expect(modmailForumChannel.threads.create).toHaveBeenCalledWith({
        name: "threadName",
        reason: "reason",
        message: {
          content: "initialMessage",
        },
        appliedTags: [openTagId],
        autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      });
      expect(mockThreadRepository.createThread).toHaveBeenCalledWith(
        "guildId",
        userId,
        "threadId"
      );
    });

    it("should create a new thread with new open tag when none exists", async () => {
      const userId = randomSnowflakeID();
      const username = "testuser";
      const newOpenTagId = randomSnowflakeID();
      const forumChannelId = randomSnowflakeID();

      const modmailForumChannel = {
        type: ChannelType.GuildForum,
        threads: {
          create: mock().mockResolvedValue({
            id: "threadId",
            guildId: "guildId",
          }),
        },
      } as unknown as ForumChannel;

      const mockUser = {
        id: "123",
      } as unknown as User;

      spyOn(client.guilds.cache, "get").mockReturnValue(guildMock);
      mockRuntimeConfigRepository.getConfig.mockResolvedValue({
        forumChannelId,
      } as RuntimeConfig);
      spyOn(client.users, "fetch").mockResolvedValue(mockUser);
      spyOn(client.channels, "fetch").mockResolvedValue(modmailForumChannel);
      spyOn(threadService, "getOpenTagId").mockResolvedValue(newOpenTagId);
      spyOn(mutualServersUtil, "getMutualServers").mockResolvedValue([]);

      spyOn(StaffThreadView, "createThreadOptions").mockReturnValue({
        name: "threadName",
        reason: "reason",
      });
      spyOn(StaffThreadView, "initialThreadMessage").mockReturnValue({
        content: "initialMessage",
      });

      const thread = mockThread();
      mockThreadRepository.createThread.mockResolvedValue(thread);
      mockThreadRepository.getLatestThreadsByUserId.mockResolvedValue([]);

      const result = await threadService["createNewThread"](userId, username);

      expect(result).toBeInstanceOf(Thread);
      expect(threadService.getOpenTagId).toHaveBeenCalled();
      expect(modmailForumChannel.threads.create).toHaveBeenCalledWith({
        name: "threadName",
        reason: "reason",
        message: {
          content: "initialMessage",
        },
        appliedTags: [newOpenTagId],
        autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      });
    });
  });

  describe("closeThread", () => {
    it("should throw an error if thread channel is not found", async () => {
      const thread = { channelId: "channelId" } as Thread;
      spyOn(client.channels, "fetch").mockResolvedValue(null);

      await expect(threadService.closeThread(thread, "userId")).rejects.toThrow(
        `Thread channel not found: ${thread.channelId}`
      );
    });

    it("should throw an error if channel is not a thread", async () => {
      const thread = { channelId: "channelId" } as Thread;
      const invalidChannel = { isThread: () => false } as ForumChannel;
      spyOn(client.channels, "fetch").mockResolvedValue(invalidChannel);

      await expect(threadService.closeThread(thread, "userId")).rejects.toThrow(
        `Not thread: ${thread.channelId}`
      );
    });

    it("should close the thread and mark it as closed in the repository", async () => {
      const thread = {
        channelId: "channelId",
        guildId: "guildId",
        originalMessageLink:
          "https://discord.com/channels/guildId/channelId/messageId",
      } as Thread;
      const openTagId = "openTagId123";
      const closedTagId = "closedTagId456";

      const runtimeConfig = {
        openTagId: openTagId,
        forumChannelId: randomSnowflakeID(),
      } as RuntimeConfig;

      const threadChannel = {
        isThread: () => true,
        appliedTags: ["unrelatedTag", openTagId],
        send: mock(),
        edit: mock(),
      } as unknown as ForumThreadChannel;

      mockRuntimeConfigRepository.getConfig.mockResolvedValue(runtimeConfig);
      spyOn(client.channels, "fetch").mockResolvedValue(threadChannel);
      spyOn(threadService, "getClosedTagId").mockResolvedValue(closedTagId);

      await threadService.closeThread(thread, "userId");

      expect(threadChannel.send).toHaveBeenCalledWith(
        expect.objectContaining({
          components: expect.any(Array),
          flags: expect.any(Number),
          allowedMentions: expect.any(Object),
        })
      );
      expect(threadService.getClosedTagId).toHaveBeenCalled();
      expect(threadChannel.edit).toHaveBeenCalledWith({
        archived: true,
        locked: true,
        // Should remove open tag and add closed tag, keeping unrelated tags
        appliedTags: ["unrelatedTag", closedTagId],
      });
      expect(mockThreadRepository.closeThread).toHaveBeenCalledWith(
        thread.channelId,
        "userId"
      );
    });
  });

  describe("getThreadByChannelId", () => {
    it("should return the thread by channel ID", async () => {
      const thread = mockThread();
      const channelId = thread.channelId;

      mockThreadRepository.getThreadByChannelId.mockResolvedValue(thread);

      const result = await threadService.getThreadByChannelId(channelId);

      expect(result).toBe(thread);
      expect(mockThreadRepository.getThreadByChannelId).toHaveBeenCalledWith(
        channelId
      );
    });
  });

  describe("getLatestThreadsByUserId", () => {
    it("should return all threads by user ID", async () => {
      const userId = randomSnowflakeID();
      const threadOpts = {
        userId: userId,
      };

      const threadClosedOpts = {
        userId: userId,
      };

      const threads = [
        mockThread(threadOpts),
        mockThread(threadClosedOpts),
        mockThread(threadClosedOpts),
      ];

      mockThreadRepository.getLatestThreadsByUserId.mockResolvedValue(threads);

      const result = await threadService.getLatestThreadsByUserId(userId, 10);

      expect(result).toBe(threads);
      expect(mockThreadRepository.getLatestThreadsByUserId).toHaveBeenCalledWith(
        userId,
        10
      );
    });
  });

  describe("getMutualServers", () => {
    it("should return mutual servers", async () => {
      const userId = randomSnowflakeID();
      const guildId1 = randomSnowflakeID();
      const guildId2 = randomSnowflakeID();

      const guild1 = {
        id: guildId1,
        name: "Server 1",
        members: { fetch: mock() },
      };

      const guild2 = {
        id: guildId2,
        name: "Server 2",
        members: { fetch: mock() },
      };

      const guildsMock: Collection<Snowflake, Guild> = new Collection([
        [guildId1, guild1 as unknown as Guild],
        [guildId2, guild2 as unknown as Guild],
      ]);

      // Setup the successful fetch for guild1
      guild1.members.fetch.mockResolvedValue(123);

      // Setup the error for guild2
      const unknownMemberError = new DiscordAPIError(
        { code: RESTJSONErrorCodes.UnknownMember, message: "Unknown Member" },
        RESTJSONErrorCodes.UnknownMember,
        404,
        "GET",
        "",
        {}
      );

      guild2.members.fetch.mockRejectedValue(unknownMemberError);

      // Mock the guilds cache values to return our guilds
      spyOn(client.guilds.cache, "values").mockReturnValue(guildsMock.values());

      // Clear mocks on mutualServersUtil
      spyOn(mutualServersUtil, "getMutualServers").mockRestore();

      const result = await mutualServersUtil.getMutualServers(client, userId);

      expect(result).toEqual([{ id: guildId1, name: "Server 1" }]);
      expect(guild1.members.fetch).toHaveBeenCalledWith(userId);
      expect(guild2.members.fetch).toHaveBeenCalledWith(userId);
    });
  });
});
