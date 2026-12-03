// The run as the model describes it. The live page and the replay page both use it.
import { useState } from 'react';
import type { Model } from '../model/model.js';
import { Board } from './Board.js';
import { DetailPane, type FetchDiff } from './DetailPane.js';
import { Meters } from './Meters.js';
import { Swimlanes } from './Swimlanes.js';

export function RunView({ model, fetchDiff }: { model: Model & { run: NonNullable<Model['run']> }; fetchDiff: FetchDiff }) {
  const [selected, setSelected] = useState<string | null>(null);
  const block = model.blocks.find((b) => b.key === selected) ?? null;
  return (
    <>
      <Meters meters={model.meters} />
      <Board columns={model.board} />
      <div className="work">
        <Swimlanes model={model} selected={selected} onSelect={setSelected} />
        <DetailPane block={block} runId={model.run.runId} targetDir={model.run.targetDir} demo={model.meters.demo} fetchDiff={fetchDiff} />
      </div>
    </>
  );
}
