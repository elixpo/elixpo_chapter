import { object, type Tool, type ToolContext } from "@/lib/agent/tools";
import { DAYS, isTimeZone, showTime, whenText } from "./schedule";
import { checkTask, createTask, requireTaskRoom, type TaskInput } from "./store";

function read(args: Record<string, unknown>, ctx: ToolContext): TaskInput {
  const days = Array.isArray(args.days) ? args.days.map((day) => DAYS.findIndex((d) => d.toLowerCase() === day)) : [];
  return checkTask(
    {
      title: args.title,
      prompt: args.instructions,
      repeat: args.repeat,
      research: args.research_report,
      time: args.time,
      date: args.date,
      days,
      monthDay: args.day_of_month,
      zone: isTimeZone(args.time_zone) ? args.time_zone : (ctx.timeZone ?? "UTC"),
    },
    ctx.plan,
  );
}

/** Lets the agent schedule a task from a chat. The person confirms it first. */
export const createTaskTool: Tool = {
  name: "create_task",
  description:
    "Schedule work for later, once or repeatedly, when the user asks for something at a set time: 'every weekday at 8, summarise the news on X', 'remind me on Friday'. " +
    "The task runs without the user and its result becomes a new chat. The user confirms it before it is saved.",
  parameters: object(
    {
      title: { type: "string", description: "A short name" },
      instructions: {
        type: "string",
        description:
          "Everything the agent needs to do the work each time, written as a request. It will not see this chat.",
      },
      repeat: { type: "string", enum: ["once", "daily", "weekdays", "weekly", "monthly"] },
      time: { type: "string", description: "24-hour HH:MM on the user's clock" },
      date: { type: "string", description: "YYYY-MM-DD, for once" },
      days: {
        type: "array",
        items: { type: "string", enum: DAYS.map((day) => day.toLowerCase()) },
        description: "For weekly",
      },
      day_of_month: { type: "integer", minimum: 1, maximum: 31, description: "For monthly" },
      research_report: {
        type: "boolean",
        description:
          "True only when the user wants a full research report each time, with many sources. It costs more.",
      },
      time_zone: { type: "string", description: "IANA name. Only when the user names another place." },
    },
    ["title", "instructions", "repeat", "time"],
  ),
  parallel: false,
  detail: (args) => String(args.title ?? ""),
  async asks(args, ctx) {
    const task = read(args, ctx);
    await requireTaskRoom(ctx.userId, ctx.plan);
    return {
      title: `Schedule “${task.title}”?`,
      text: `${whenText(task)} (${task.zone})\n${task.research ? "Writes a research report. " : ""}Up to ${task.creditLimit} credits each time\n\n${task.prompt}`,
      action: "Schedule",
      always: false,
    };
  },
  async run(args, ctx) {
    const task = await createTask(ctx.userId, ctx.plan, read(args, ctx));
    const next = task.nextRunAt ? showTime(task.nextRunAt, task.zone) : "";
    return {
      output: `Scheduled: ${whenText(task)}, ${task.zone}. First run: ${next}. The user can change, pause or delete it on the [Tasks](/tasks) page.`,
      note: `First run ${next}`,
    };
  },
};
