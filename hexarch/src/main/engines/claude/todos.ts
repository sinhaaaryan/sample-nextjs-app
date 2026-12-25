import type { Todo } from '@shared/types'
import { contentText, isRecord, str, type ToolInput } from './tools'

const STATUS: Record<string, Todo['status']> = { pending: 'pending', in_progress: 'active', completed: 'done' }

/**
 * Follows a todo list through finished tool calls. Claude Code has two sets of tools for it: TodoWrite
 * replaces the list, the Task tools change one entry at a time. Returns undefined when nothing changed.
 */
export function applyTodoTool(todos: Todo[], name: string, input: ToolInput, content: unknown, structured: unknown): Todo[] | undefined {
  const output = isRecord(structured) ? structured : {}
  switch (name) {
    case 'TodoWrite': {
      if (!Array.isArray(input.todos)) return undefined
      return input.todos.filter(isRecord).map((todo, index) => ({
        id: String(index + 1),
        text: str(todo.content) ?? '',
        status: STATUS[String(todo.status)] ?? 'pending',
      }))
    }
    case 'TaskCreate': {
      const task = isRecord(output.task) ? output.task : undefined
      const id = str(task?.id) ?? /^Task #(\S+) created/.exec(contentText(content))?.[1]
      const text = str(task?.subject) ?? str(input.subject)
      if (!id || !text) return undefined
      return [...todos.filter((todo) => todo.id !== id), { id, text, status: 'pending' }]
    }
    case 'TaskUpdate': {
      const id = str(input.taskId)
      if (!id || output.success === false) return undefined
      if (input.status === 'deleted') return todos.filter((todo) => todo.id !== id)
      const status = STATUS[String(input.status)]
      const subject = str(input.subject)
      if ((!status && !subject) || !todos.some((todo) => todo.id === id)) return undefined
      return todos.map((todo) => (todo.id === id ? { ...todo, text: subject ?? todo.text, status: status ?? todo.status } : todo))
    }
    case 'TaskList': {
      if (!Array.isArray(output.tasks)) return undefined
      return output.tasks.filter(isRecord).map((task) => ({
        id: String(task.id),
        text: str(task.subject) ?? '',
        status: STATUS[String(task.status)] ?? 'pending',
      }))
    }
  }
  return undefined
}
