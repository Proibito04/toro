import { z } from "zod";
import type { CodexService } from "../services/codex.service.js";
import type { GoalPriority, GoalStatus, MemoryCategory, MemoryService } from "../services/memory.service.js";
import { defineTool, projectIdOf, type ToolDefinition } from "./define.js";

export interface MemoryToolServices {
  memoryService: MemoryService;
  codexService: CodexService;
}

export function buildMemoryTools(services: MemoryToolServices): ToolDefinition[] {
  const { memoryService, codexService } = services;
  return [
    defineTool({
      name: "list_memories",
      category: "second_brain",
      kind: "read",
      description: "List saved second-brain memories/context notes.",
      shape: {
        category: z.enum(["fact", "preference", "context", "decision", "person", "project"]).optional(),
        project_slug: z.string().optional(),
        pinned_only: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      execute: async (args, ctx) => {
        const projectId = projectIdOf(codexService, args.project_slug, ctx);
        return memoryService.listMemories({
          category: args.category,
          projectId,
          pinnedOnly: args.pinned_only,
          limit: args.limit ?? 30,
        });
      },
    }),

    defineTool({
      name: "search_memories",
      category: "second_brain",
      kind: "read",
      description: "Search saved second-brain memories and context notes using full-text search.",
      shape: {
        query: z.string().min(1),
        project_slug: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      execute: async (args, ctx) => {
        const projectId = projectIdOf(codexService, args.project_slug, ctx);
        return memoryService.searchMemories(args.query, {
          projectId,
          limit: args.limit ?? 15,
        });
      },
    }),

    defineTool({
      name: "save_memory",
      category: "second_brain",
      kind: "safe_write",
      description:
        "Save a persistent fact, preference, decision, person info, or project context into Toro's second brain (what Toro remembers about Edoardo). When Edoardo asks to write down a note for himself, use create_note instead (his notebook, on his phone).",
      shape: {
        title: z.string().min(1),
        content: z.string().min(1),
        category: z
          .enum(["fact", "preference", "context", "decision", "person", "project"])
          .optional(),
        tags: z.array(z.string()).optional(),
        project_slug: z.string().optional(),
        pinned: z.boolean().optional(),
      },
      execute: async (args, ctx) => {
        const projectId = projectIdOf(codexService, args.project_slug, ctx) ?? null;
        return memoryService.saveMemory({
          title: args.title,
          content: args.content,
          category: (args.category as MemoryCategory) ?? "context",
          tags: args.tags,
          projectId,
          sourceConversationId: ctx.conversationId ?? null,
          pinned: args.pinned,
        });
      },
    }),

    defineTool({
      name: "delete_memory",
      category: "second_brain",
      kind: "safe_write",
      description: "Delete a saved memory by its ID.",
      shape: {
        memory_id: z.string().min(1),
      },
      execute: async (args) => ({ deleted: memoryService.deleteMemory(args.memory_id) }),
    }),
  ];
}

export function buildGoalTools(services: MemoryToolServices): ToolDefinition[] {
  const { memoryService, codexService } = services;
  return [
    defineTool({
      name: "list_goals",
      category: "second_brain",
      kind: "read",
      description: "List personal and project goals.",
      shape: {
        status: z.enum(["active", "paused", "completed", "archived"]).optional(),
        project_slug: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      execute: async (args, ctx) => {
        const projectId = projectIdOf(codexService, args.project_slug, ctx);
        return memoryService.listGoals({
          status: args.status as GoalStatus | undefined,
          projectId,
          limit: args.limit ?? 30,
        });
      },
    }),

    defineTool({
      name: "create_goal",
      category: "second_brain",
      kind: "safe_write",
      description: "Create a new personal or project goal.",
      shape: {
        title: z.string().min(1),
        description: z.string().optional(),
        priority: z.enum(["low", "medium", "high"]).optional(),
        target_date: z.string().optional(),
        project_slug: z.string().optional(),
      },
      execute: async (args, ctx) => {
        const projectId = projectIdOf(codexService, args.project_slug, ctx) ?? null;
        return memoryService.createGoal({
          title: args.title,
          description: args.description,
          priority: (args.priority as GoalPriority) ?? "medium",
          targetDate: args.target_date ?? null,
          projectId,
        });
      },
    }),

    defineTool({
      name: "update_goal",
      category: "second_brain",
      kind: "safe_write",
      description: "Update a goal's status, priority, description, target_date, or progress_notes.",
      shape: {
        goal_id: z.string().min(1),
        title: z.string().optional(),
        description: z.string().optional(),
        status: z.enum(["active", "paused", "completed", "archived"]).optional(),
        priority: z.enum(["low", "medium", "high"]).optional(),
        target_date: z.string().nullable().optional(),
        progress_notes: z.string().optional(),
      },
      execute: async (args) => {
        const res = memoryService.updateGoal(args.goal_id, {
          title: args.title,
          description: args.description,
          status: args.status as GoalStatus | undefined,
          priority: args.priority as GoalPriority | undefined,
          targetDate: args.target_date,
          progressNotes: args.progress_notes,
        });
        if (!res) throw new Error(`Goal not found: ${args.goal_id}`);
        return res;
      },
    }),
  ];
}
