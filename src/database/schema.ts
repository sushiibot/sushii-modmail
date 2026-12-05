import { sql } from "drizzle-orm";
import {
  check,
  integer,
  sqliteTable,
  text,
  primaryKey,
  index,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const threads = sqliteTable(
  "threads",
  {
    // Discord IDs are 64-bit integers, but we store them as strings to avoid
    // precision loss. Discord.js uses strings for IDs anyways.
    guildId: text().notNull(),
    threadId: text().notNull().primaryKey(),
    recipientId: text().notNull(),

    // User metadata
    title: text(),

    // Application code always sets this explicitly at insert time
    // (thread.repository.ts) -- this default only matters for a bare
    // INSERT that omits the column, and as a real insert-time SQL
    // expression (not `new Date()`, evaluated once at schema-load time)
    // it stops every `db:generate` run from seeing a "changed" default
    // and forcing a full drop-and-recreate of this table.
    createdAt: integer({ mode: "timestamp" })
      .notNull()
      .default(sql`(strftime('%s','now'))`),
    closedAt: integer({ mode: "timestamp" }),

    closedBy: text(),

    // The currently-live toolbar message in this thread, if any. This
    // message is either the toolbar riding as an overlay on the latest
    // relayed content, or (when toolbarIsStandalone) a toolbar-only
    // message with no relayed content of its own -- see ToolbarService.
    toolbarMessageId: text(),

    // True iff toolbarMessageId points at a toolbar-only message (the
    // initial thread toolbar, a component-budget fallback toolbar, or one
    // reposted by bumpToBottom) rather than an overlay riding on a real
    // relayed message. Read before deciding whether stripBearer may safely
    // delete the old bearer outright (standalone) or must re-render it from
    // its message row instead (overlay, which is real content). Defaults to
    // true because every thread's toolbarMessageId predates the overlay
    // design and was always a standalone toolbar message under the old
    // fold-based behavior.
    toolbarIsStandalone: integer({ mode: "boolean" }).notNull().default(true),
  },
  (table) => [
    // Ensure IDs are numeric
    check("guild_id_check", sql`${table.guildId} NOT GLOB '*[^0-9]*'`),
    check("thread_id_check", sql`${table.threadId} NOT GLOB '*[^0-9]*'`),
    check("recipient_id_check", sql`${table.recipientId} NOT GLOB '*[^0-9]*'`),
    check(
      "closedby_id_check",
      sql`${table.closedBy} IS NULL OR ${table.closedBy} NOT GLOB '*[^0-9]*'`
    ),
    check(
      "toolbar_message_id_check",
      sql`${table.toolbarMessageId} IS NULL OR ${table.toolbarMessageId} NOT GLOB '*[^0-9]*'`
    ),
  ]
);

export const messages = sqliteTable(
  "messages",
  {
    threadId: text()
      .notNull()
      .references(() => threads.threadId, { onDelete: "cascade" }),
    // This is always the message in the modmail thread
    // Could be staff message (resent) or user message (relayed)
    messageId: text().notNull().primaryKey(),
    authorId: text().notNull(),
    isStaff: integer({ mode: "boolean" }).notNull(),

    // If staff message relayed to user, this is the relayed message in DMs
    staffRelayedMessageId: text(),

    // If user message relayed to staff, this is the ORIGINAL message in DMs
    userDmMessageId: text(),

    // Metadata, mostly useful for re-building the message in staff thread
    // Staff only fields.
    content: text(), // Can be null if attachment only
    forwarded: integer({ mode: "boolean" }).notNull().default(false),

    // Attachments / Stickers
    // Need to save them to edit component v2 images without needing to parse
    // the fields
    attachmentUrls: text().notNull().default("[]"), // JSON string of attachment URLs
    stickers: text().notNull().default("[]"), // JSON string of sticker.name, sticker.url

    // Flags
    isAnonymous: integer({ mode: "boolean" }).default(false),
    isPlainText: integer({ mode: "boolean" }).default(false),
    isSnippet: integer({ mode: "boolean" }).default(false),

    // State
    isDeleted: integer({ mode: "boolean" }).notNull().default(false),

    // Staff-only render flags, persisted so a toolbar-overlay strip (see
    // ToolbarService.renderMessageBase) can re-render this message from its
    // stored model without misrepresenting a failed DM, a since-edited
    // message, a deletion, or a snippet send as if none of those happened.
    dmFailed: integer({ mode: "boolean" }),
    editedById: text(),
    deletedById: text(),
    snippetName: text(),
  },
  (table) => [
    // IDs
    check("thread_id_check", sql`${table.threadId} NOT GLOB '*[^0-9]*'`),
    check("message_id_check", sql`${table.messageId} NOT GLOB '*[^0-9]*'`),
    check("author_id_check", sql`${table.authorId} NOT GLOB '*[^0-9]*'`),
    check(
      "dm_message_id_check",
      sql`${table.staffRelayedMessageId} NOT GLOB '*[^0-9]*'`
    ),
    check(
      "user_dm_message_id_check",
      sql`${table.userDmMessageId} NOT GLOB '*[^0-9]*'`
    ),

    // If staff message: Must have relayed message && No user message
    // If user message: Must have no relayed message && Must have user message
    // Staff exception: a DM delivery failure (dmFailed) never produces a
    // relayed message, but the staff-thread message itself still needs a
    // row so a toolbar-overlay strip can re-render it faithfully.
    check(
      "message_type_check",
      sql`(
            ${table.isStaff} = 1
            AND (${table.staffRelayedMessageId} IS NOT NULL OR ${table.dmFailed} = 1)
            AND ${table.userDmMessageId} IS NULL)
          OR
          (
            ${table.isStaff} = 0
            AND ${table.userDmMessageId} IS NOT NULL
            AND ${table.staffRelayedMessageId} IS NULL
          )`
    ),

    // Metadata
    // If staff, must have all metadata columns
    // If user, content column is optional.
    check(
      "staff_metadata_check",
      sql`
        ${table.isStaff} = 0
        OR
        (
          ${table.isStaff} = 1
          AND ${table.isAnonymous} IS NOT NULL
          AND ${table.isPlainText} IS NOT NULL
          AND ${table.isSnippet} IS NOT NULL
        )`
    ),
  ]
);

export const messageEdits = sqliteTable(
  "message_versions",
  {
    messageId: text()
      .notNull()
      .references(() => messages.messageId, {
        onDelete: "cascade",
      }),
    version: integer().notNull(),
    // Only track edit history for content as users can't edit attachments.
    // This means content is NOT null. If there's some other non-content edit,
    // ignore.
    content: text().notNull(),
    editedAt: integer({ mode: "timestamp" })
      .notNull()
      .default(sql`(strftime('%s','now'))`),
  },
  (table) => [primaryKey({ columns: [table.messageId, table.version] })]
);

// Additional messages, if source messages are too long. This will (likely) only
// be user messages, as staff messages are relayed in a single message that
// don't contain any additional content (e.g. edit history).
export const additionalMessageIds = sqliteTable("additional_message_ids", {
  // This is the message saved in the staff thread, which is the main
  mainMessageId: text()
    .primaryKey()
    .references(() => messages.messageId, { onDelete: "cascade" }),

  // We don't need additional ordering since the ID itself can be used to
  // determine the order.
  additionalMessageId: text().unique().notNull(),
});

export const snippets = sqliteTable(
  "snippets",
  {
    guildId: text().notNull(),
    name: text().notNull(),
    content: text().notNull(),

    // Manually assigned slot (1-4) for the toolbar's quick-access snippet
    // buttons. NULL means not pinned. Not frequency-based on purpose --
    // button positions should stay stable for staff muscle memory.
    pinnedPosition: integer(),
  },
  (table) => [
    check("guild_id_check", sql`${table.guildId} NOT GLOB '*[^0-9]*'`),
    check(
      "pinned_position_check",
      sql`${table.pinnedPosition} IS NULL OR ${table.pinnedPosition} BETWEEN 1 AND 4`
    ),
    uniqueIndex("snippets_pinned_position_idx").on(
      table.guildId,
      table.pinnedPosition
    ),
  ]
);

// Configs that can only be set in run-time and need to be persisted
export const runtimeConfig = sqliteTable(
  "config",
  {
    guildId: text().notNull().primaryKey(),

    // Discord application id of the bot that owns this guild's config.
    // NULL means not yet claimed by any bot (legacy rows from before
    // multi-bot support existed).
    applicationId: text(),

    // Internal config -- not user facing
    openTagId: text(),
    closedTagId: text(),

    // Base
    prefix: text(),

    // Channel IDs
    forumChannelId: text(),
    logsChannelId: text(),

    // Permission requirement - JSON array of role IDs
    requiredRoleIds: text().notNull().default("[]"),

    // Threads
    initialMessage: text(),
    anonymousSnippets: integer({ mode: "boolean" }).notNull().default(true),

    // Role Notifications
    notificationRoleId: text(),
    notificationSilent: integer({ mode: "boolean" }).notNull().default(false),

    // Bot Status
    botStatus: text(),

    // Image transcripts
    imageTranscripts: integer({ mode: "boolean" }).notNull().default(true),
    imageTranscriptNoticeShown: integer({ mode: "boolean" })
      .notNull()
      .default(false),
  },
  (table) => [
    check("guild_id_check", sql`${table.guildId} NOT GLOB '*[^0-9]*'`),
    check("open_tag_id_check", sql`${table.openTagId} NOT GLOB '*[^0-9]*'`),
  ]
);

export const bots = sqliteTable(
  "bots",
  {
    applicationId: text().notNull().primaryKey(),
    discordToken: text().notNull(),
    name: text().notNull(),
    mailGuildId: text().notNull(),
    createdAt: integer({ mode: "timestamp" })
      .notNull()
      .default(sql`(strftime('%s','now'))`),
  },
  (table) => [
    uniqueIndex("bots_discord_token_idx").on(table.discordToken),
    uniqueIndex("bots_guild_id_idx").on(table.mailGuildId),
    uniqueIndex("bots_name_idx").on(sql`lower(${table.name})`),
    // `NOT GLOB '*[^0-9]*'` alone is satisfied by an empty string (no
    // character violates the pattern) -- length(...) > 0 closes that gap
    // so a blank guild/application id can't slip past the check and reach
    // a Discord API call downstream.
    check(
      "mail_guild_id_check",
      sql`length(${table.mailGuildId}) > 0 AND ${table.mailGuildId} NOT GLOB '*[^0-9]*'`
    ),
    check(
      "application_id_check",
      sql`length(${table.applicationId}) > 0 AND ${table.applicationId} NOT GLOB '*[^0-9]*'`
    ),
  ]
);

// Separate from `bots` deliberately: removing every bot row must NOT cause
// the next boot to look "unseeded" and re-import stale env vars.
export const botRosterSeedState = sqliteTable(
  "bot_roster_seed_state",
  {
    // Always inserted as literal 1 -- DEFAULT is ignored on an INTEGER
    // PRIMARY KEY rowid alias, so an omitted column gets an auto rowid
    // instead of the intended default.
    id: integer().primaryKey(),
    seededAt: integer({ mode: "timestamp" })
      .notNull()
      .default(sql`(strftime('%s','now'))`),
  },
  (table) => [check("single_row_check", sql`${table.id} = 1`)]
);

export const botEmojis = sqliteTable(
  "bot_emojis",
  {
    name: text().notNull(),
    id: text().notNull().primaryKey(),
    sha256: text().notNull(),
    // Discord application id. NULL means not yet claimed by any bot
    // (legacy rows from before multi-bot support existed).
    applicationId: text(),
  },
  (table) => [
    uniqueIndex("bot_emojis_app_name_idx").on(
      table.applicationId,
      table.name
    ),
  ]
);
