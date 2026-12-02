// AC-37: the seven columns, each card with its round count.
import type { Model } from '../model/model.js';

export function Board({ columns }: { columns: Model['board'] }) {
  return (
    <section aria-label="Task board" className="board">
      {columns.map((column) => (
        <div key={column.status} className={`column ${column.status}`}>
          <h2>
            {column.title} <span className="muted">{column.cards.length}</span>
          </h2>
          {column.cards.map((card) => (
            <article key={card.id} className="card">
              <span className="muted">{card.id}</span>
              <span>{card.title}</span>
              <span className="muted small">{card.rounds === 1 ? '1 round' : `${card.rounds} rounds`}</span>
              {card.skipped && <span className="tag">skipped</span>}
            </article>
          ))}
        </div>
      ))}
    </section>
  );
}
