import { ipcMain } from "electron";
import { db } from "../../db";
import { apps, chats, messages } from "../../db/schema";
import { desc, eq, and, like } from "drizzle-orm";
import { z } from "zod";
import type { ChatSearchResult, ChatSummary } from "../../lib/schemas";
import { createLoggedHandler } from "./safe_handle";
import { createValidatedHandler } from "../validation/ipc_validation";
import {
  CreateChatParamsSchema,
  GetChatParamsSchema,
  GetChatsParamsSchema,
  SearchChatParamsSchema,
  ChatIdSchema,
  AppIdSchema,
} from "../validation/schemas";

import log from "electron-log";
import { getDyadAppPath } from "../../paths/paths";
import { UpdateChatParams } from "../ipc_types";
import { getCurrentCommitHash } from "../utils/git_utils";

const logger = log.scope("chat_handlers");
const handle = createLoggedHandler(logger);

export function registerChatHandlers() {
  handle(
    "create-chat",
    createValidatedHandler(
      CreateChatParamsSchema,
      async (_, { appId, title }): Promise<number> => {
    // Get the app's path first
    const app = await db.query.apps.findFirst({
      where: eq(apps.id, appId),
      columns: {
        path: true,
      },
    });

    if (!app) {
      throw new Error("App not found");
    }

    let initialCommitHash = null;
    try {
      // Get the current git revision of main branch
      initialCommitHash = await getCurrentCommitHash({
        path: getDyadAppPath(app.path),
        ref: "main",
      });
    } catch (error) {
      logger.error("Error getting git revision:", error);
      // Continue without the git revision
    }

    // Create a new chat
    const [chat] = await db
      .insert(chats)
      .values({
        appId,
        title,
        initialCommitHash,
      })
      .returning();
    logger.info(
      "Created chat:",
      chat.id,
      "for app:",
      appId,
      "with title:",
      title,
      "with initial commit hash:",
      initialCommitHash,
    );
    return chat.id;
      }
    ),
  );

  handle(
    "get-chat",
    createValidatedHandler(
      GetChatParamsSchema,
      async (_, { chatId }) => {
    const chat = await db.query.chats.findFirst({
      where: eq(chats.id, chatId),
      with: {
        messages: {
          orderBy: (messages, { asc }) => [asc(messages.createdAt)],
        },
      },
    });

    if (!chat) {
      throw new Error("Chat not found");
    }

    return chat;
      }
    ),
  );

  handle(
    "get-chats",
    createValidatedHandler(
      GetChatsParamsSchema,
      async (_, { appId }): Promise<ChatSummary[]> => {
    // If appId is provided, filter chats for that app
    const query = appId
      ? db.query.chats.findMany({
          where: eq(chats.appId, appId),
          columns: {
            id: true,
            title: true,
            createdAt: true,
            appId: true,
          },
          orderBy: [desc(chats.createdAt)],
        })
      : db.query.chats.findMany({
          columns: {
            id: true,
            title: true,
            createdAt: true,
            appId: true,
          },
          orderBy: [desc(chats.createdAt)],
        });

    const allChats = await query;
    return allChats;
      }
    ),
  );

  handle(
    "delete-chat",
    createValidatedHandler(
      GetChatParamsSchema,
      async (_, { chatId }): Promise<void> => {
        await db.delete(chats).where(eq(chats.id, chatId));
      }
    ),
  );

  handle(
    "update-chat",
    createValidatedHandler(
      z.object({
        chatId: ChatIdSchema,
        title: z.string().max(200, "Title too long").optional(),
      }),
      async (_, { chatId, title }) => {
        await db.update(chats).set({ title }).where(eq(chats.id, chatId));
      }
    ),
  );

  handle(
    "delete-messages",
    createValidatedHandler(
      GetChatParamsSchema,
      async (_, { chatId }): Promise<void> => {
        await db.delete(messages).where(eq(messages.chatId, chatId));
      }
    ),
  );

  handle(
    "search-chats",
    createValidatedHandler(
      SearchChatParamsSchema,
      async (_, { appId, query }): Promise<ChatSearchResult[]> => {
      // 1) Find chats by title and map to ChatSearchResult with no matched message
      const chatTitleMatches = await db
        .select({
          id: chats.id,
          appId: chats.appId,
          title: chats.title,
          createdAt: chats.createdAt,
        })
        .from(chats)
        .where(and(eq(chats.appId, appId), like(chats.title, `%${query}%`)))
        .orderBy(desc(chats.createdAt))
        .limit(10);

      const titleResults: ChatSearchResult[] = chatTitleMatches.map((c) => ({
        id: c.id,
        appId: c.appId,
        title: c.title,
        createdAt: c.createdAt,
        matchedMessageContent: null,
      }));

      // 2) Find messages that match and join to chats to build one result per message
      const messageResults = await db
        .select({
          id: chats.id,
          appId: chats.appId,
          title: chats.title,
          createdAt: chats.createdAt,
          matchedMessageContent: messages.content,
        })
        .from(messages)
        .innerJoin(chats, eq(messages.chatId, chats.id))
        .where(
          and(eq(chats.appId, appId), like(messages.content, `%${query}%`)),
        )
        .orderBy(desc(chats.createdAt))
        .limit(10);

      // Combine: keep title matches and per-message matches
      const combined: ChatSearchResult[] = [...titleResults, ...messageResults];
      const uniqueChats = Array.from(
        new Map(combined.map((item) => [item.id, item])).values(),
      );

      // Sort newest chats first
      uniqueChats.sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );

      return uniqueChats;
      }
    ),
  );
}
