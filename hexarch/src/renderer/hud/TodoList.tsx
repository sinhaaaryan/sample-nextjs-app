import type { Todo } from '@shared/types'
import './todos.css'

export function TodoList({ todos }: { todos: Todo[] }) {
  return (
    <ol className="todos">
      {todos.map((t) => (
        <li key={t.id} data-status={t.status}>
          <span className="todo-mark" aria-hidden="true" />
          <span>{t.text}<span className="sr-only"> ({t.status === 'done' ? 'done' : t.status === 'active' ? 'in progress' : 'to do'})</span></span>
        </li>
      ))}
    </ol>
  )
}
