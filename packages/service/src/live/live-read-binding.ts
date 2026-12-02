import {
  type LiveSelect,
  type LiveSelection,
  type LiveStatement,
  liveSelection,
  liveStatementOf,
} from "@repo/database/core/live-statement";
import type { DatabaseServices, StoreFailure } from "@repo/database/core/query";
import type { SyncTable } from "@repo/database/sync/sync-table";
import {
  type AnyLiveRead,
  type AnyLiveRows,
  LIVE_MODE,
  LIVE_PARAM,
  type LiveReadParams,
  ORDER,
} from "@repo/features/live-read";
import type { SealedLiveQueryWire } from "@repo/features/live-wire";
import {
  asc,
  type Column,
  desc,
  type GetColumnData,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { Duration, type Effect, Record as EffectRecord, Option, type Schema } from "effect";
import type { HostedRefusal } from "../http/http-effect.js";
import type { WebServices } from "../runtime.js";
import type { LiveReadName, LiveTopics, SyncMoved } from "../sync/live-query.js";
import type { LivePage, LivePageBinding } from "./live-pages.js";

export const WATCHED_LOOK = Duration.seconds(1);

type LiveColumns = Readonly<Record<string, SQLWrapper>>;

type NoInstants = Readonly<Record<never, SQLWrapper>>;

type SelectedRow<Columns, Instants> = {
  readonly [Key in keyof LiveSelection<Columns, Instants>]: LiveSelection<
    Columns,
    Instants
  >[Key] extends SQL.Aliased<infer Value>
    ? Value
    : never;
};

type Agrees<Selected, Declared> = [Selected] extends [Declared]
  ? (null extends Selected ? true : false) extends (null extends Declared ? true : false)
    ? true
    : false
  : false;

type Disagreeing<Selected, Declared> = {
  readonly [Key in keyof Selected | keyof Declared]-?: Key extends keyof Selected
    ? Key extends keyof Declared
      ? Agrees<Selected[Key], Declared[Key]> extends true
        ? never
        : Key
      : Key
    : Key;
}[keyof Selected | keyof Declared];

type RowTie<Part extends AnyLiveRows, Columns, Instants> = [
  Disagreeing<SelectedRow<Columns, Instants>, Part["row"]["Encoded"]>,
] extends [never]
  ? unknown
  : {
      readonly "the selection disagrees with its declared row at": `${Disagreeing<
        SelectedRow<Columns, Instants>,
        Part["row"]["Encoded"]
      > &
        string}`;
    };

interface Orderable {
  orderBy(...columns: SQL[]): LiveSelect;
}

interface LivePartColumns<Columns extends LiveColumns, Instants extends LiveColumns> {
  readonly columns: Columns;
  readonly instants?: Instants;
  readonly ordered?: boolean;
}

export function outerJoined<Joined extends Column>(
  column: Joined,
): SQL<GetColumnData<Joined> | null> {
  return sql<GetColumnData<Joined> | null>`${column}`;
}

export function columnAs<Declared>(column: Column): SQLWrapper<Declared> {
  // SAFETY: the column renders as itself; only the type a row is held to narrows.
  return column as SQLWrapper<Declared>;
}

export function ownOrder(select: LiveSelect): Orderable {
  return {
    orderBy: (...columns) => {
      if (columns.length > 0) throw new Error("a statement that orders itself takes no order");

      return select;
    },
  };
}

export function liveRowsStatement<
  Part extends AnyLiveRows,
  const Columns extends LiveColumns,
  const Instants extends LiveColumns = NoInstants,
>(
  part: Part,
  selected: LivePartColumns<Columns, Instants> & RowTie<Part, Columns, Instants>,
  build: (selection: LiveSelection<Columns, Instants>) => Orderable,
): Option.Option<LiveStatement> {
  const instants: LiveColumns = selected.instants ?? {};
  const columns: LiveColumns = selected.columns;
  const declared = selected.ordered === false ? [] : part.order;

  const order = declared.map(([field, way]) => {
    const column = columns[field] ?? instants[field];

    if (column === undefined)
      throw new Error(`a live read orders by ${field}, which it does not select`);

    return way === ORDER.ASC ? asc(column) : desc(column);
  });

  return liveStatementOf(
    build(liveSelection(selected.columns, selected.instants)).orderBy(...order),
  );
}

type BesideOf<Read extends AnyLiveRead> = Schema.Struct<Read["beside"]>["Type"];

export type PartOf<Read extends AnyLiveRead> = keyof Read["parts"] & string;

type PartStatements<Read extends AnyLiveRead> = {
  readonly [Part in keyof Read["parts"]]: Option.Option<LiveStatement>;
};

interface LiveReadRequest<Read extends AnyLiveRead> {
  readonly request: Request;
  readonly params: LiveReadParams<Read>;
}

type ServedParams<Read extends AnyLiveRead> = Readonly<{
  [Key in keyof Read["params"] & string as Read["params"][Key] extends typeof LIVE_PARAM.SERVED
    ? Key
    : never]: string;
}>;

interface LiveCursorStanding {
  readonly next: string;
  stands(asked: string): boolean;
}

interface LiveCursorBinding<Read extends AnyLiveRead> {
  readonly parts: readonly PartOf<Read>[];
  standing(
    params: LiveReadParams<Read>,
  ): Effect.Effect<LiveCursorStanding, StoreFailure, DatabaseServices>;
}

type OwnSource = SyncTable | { readonly table: SyncTable; readonly column: PgColumn };

interface OwnKeyed {
  readonly table: SyncTable;
  readonly column: string;
}

interface OwnPart {
  readonly key: string;
  readonly sources: readonly OwnKeyed[];
}

interface LiveDeltaBinding<Read extends AnyLiveRead> {
  readonly whole: readonly SyncTable[];
  readonly anyTopic: readonly SyncTable[];
  reach?(params: LiveReadParams<Read>): LiveTopics;
  readonly own: Readonly<Partial<Record<PartOf<Read>, OwnSource | readonly OwnSource[]>>>;
  withheld?(
    params: LiveReadParams<Read>,
    moved: SyncMoved,
  ): Readonly<Partial<Record<PartOf<Read>, Option.Option<LiveStatement>>>>;
  statements(params: LiveReadParams<Read>, moved: SyncMoved): PartStatements<Read>;
  readonly page?: LivePageBinding<LiveReadParams<Read>, PartStatements<Read>>;
}

type LiveReadQuery = Readonly<Record<string, string | undefined>>;

interface LiveReadAnswering<Read extends AnyLiveRead> {
  admit?(
    params: LiveReadParams<Read>,
    query: LiveReadQuery,
  ): Effect.Effect<void, HostedRefusal, WebServices>;
  serve?(
    params: Omit<LiveReadParams<Read>, keyof ServedParams<Read>>,
    query: LiveReadQuery,
    request: Request,
  ): Effect.Effect<ServedParams<Read>, HostedRefusal, WebServices>;
  readonly look?: Duration.Duration;
  beside?(asked: LiveReadRequest<Read>): Effect.Effect<BesideOf<Read>, HostedRefusal, WebServices>;
  woken?(heardAt: number): Effect.Effect<void>;
  answered?(queries: Readonly<Record<string, SealedLiveQueryWire>>): Effect.Effect<void>;
}

export interface LiveReadBinding<Read extends AnyLiveRead, Topics extends LiveTopics = LiveTopics>
  extends LiveReadAnswering<Read> {
  readonly reads: readonly SyncTable[];
  topics(params: LiveReadParams<Read>): Topics;
  statements(params: LiveReadParams<Read>, past?: string): PartStatements<Read>;
  readonly cursor?: LiveCursorBinding<Read>;
  readonly delta?: LiveDeltaBinding<Read>;
}

interface BoundDelta<Read extends AnyLiveRead> {
  readonly whole: readonly SyncTable[];
  readonly anyTopic: readonly SyncTable[];
  reach?(params: LiveReadParams<Read>): LiveTopics;
  readonly own: ReadonlyMap<PartOf<Read>, OwnPart>;
  withheld?(
    params: LiveReadParams<Read>,
    moved: SyncMoved,
  ): Readonly<Partial<Record<PartOf<Read>, Option.Option<LiveStatement>>>>;
  statements(
    params: LiveReadParams<Read>,
    moved: SyncMoved,
  ): Option.Option<Readonly<Record<PartOf<Read>, LiveStatement>>>;
  readonly page?: LivePageBinding<
    LiveReadParams<Read>,
    Option.Option<Readonly<Record<PartOf<Read>, LiveStatement>>>
  >;
}

export interface BoundLiveRead<
  Read extends AnyLiveRead = AnyLiveRead,
  Topics extends LiveTopics = LiveTopics,
> extends LiveReadAnswering<Read> {
  readonly declaration: Read;
  readonly name: LiveReadName;
  readonly params: readonly (keyof Read["params"] & string)[];
  readonly reads: readonly SyncTable[];
  topics(params: LiveReadParams<Read>): Topics;
  statements(
    params: LiveReadParams<Read>,
    past?: string,
  ): Option.Option<Readonly<Record<PartOf<Read>, LiveStatement>>>;
  readonly cursor?: LiveCursorBinding<Read>;
  readonly delta?: BoundDelta<Read>;
}

export interface AnyBoundRead {
  readonly declaration: AnyLiveRead;
  readonly name: LiveReadName;
  readonly params: readonly string[];
  readonly reads: readonly SyncTable[];
  topics(params: Readonly<Record<string, string>>): LiveTopics;
  statements(
    params: Readonly<Record<string, string>>,
    past?: string,
  ): Option.Option<Readonly<Record<string, LiveStatement>>>;
  readonly cursor?: {
    standing(
      params: Readonly<Record<string, string>>,
    ): Effect.Effect<LiveCursorStanding, StoreFailure, DatabaseServices>;
  };
  readonly delta?: {
    statements(
      params: Readonly<Record<string, string>>,
      moved: SyncMoved,
    ): Option.Option<Readonly<Record<string, LiveStatement>>>;
  };
}

function allBuilt<Read extends AnyLiveRead>(
  statements: PartStatements<Read>,
): Option.Option<Readonly<Record<PartOf<Read>, LiveStatement>>> {
  // SAFETY: every part's statement is built, under the part's own name.
  return Option.all(statements) as Option.Option<Readonly<Record<PartOf<Read>, LiveStatement>>>;
}

function ownParts<Read extends AnyLiveRead>(
  read: Read,
  own: LiveDeltaBinding<Read>["own"],
): BoundDelta<Read>["own"] {
  const parts = new Map<PartOf<Read>, OwnPart>();

  // SAFETY: `own`'s keys are parts of the read, each naming its tables or none.
  for (const [part, named] of Object.entries(own) as [
    PartOf<Read>,
    OwnSource | readonly OwnSource[] | undefined,
  ][]) {
    if (named === undefined) continue;
    const key = read.parts[part]?.key ?? "";
    // SAFETY: a part names one source or a list of them, and `Array.isArray` does not narrow a readonly list away.
    const sources: readonly OwnSource[] = Array.isArray(named) ? named : [named as OwnSource];

    const keyed = sources.map((source): OwnKeyed => {
      const table = "table" in source ? source.table : source;
      const column = "table" in source ? source.column.name : key;

      if (!table.log?.key.includes(column)) {
        throw new Error(
          `the live read ${read.name}'s ${part} is keyed by ${column}, which ${table.name}'s log names no row by`,
        );
      }

      return { table, column };
    });

    parts.set(part, { key, sources: keyed });
  }

  return parts;
}

export function bindLiveRead<
  Read extends AnyLiveRead & { readonly name: LiveReadName },
  Topics extends LiveTopics,
>(read: Read, binding: LiveReadBinding<Read, Topics>): BoundLiveRead<Read, Topics> {
  if (binding.reads.length === 0) throw new Error(`the live read ${read.name} reads no table`);
  const cursor = binding.cursor !== undefined && binding.cursor.parts.length > 0;

  if (cursor !== (read.mode === LIVE_MODE.CURSOR))
    throw new Error(`the live read ${read.name} names cursor parts only in cursor mode`);

  if ((binding.delta !== undefined) !== (read.mode === LIVE_MODE.DELTA))
    throw new Error(`the live read ${read.name} answers deltas only in delta mode`);
  const unlogged = binding.reads.find((table) => table.log === undefined);

  if (binding.delta !== undefined && unlogged !== undefined) {
    throw new Error(
      `the live read ${read.name} answers deltas but reads ${unlogged.name}, which no log row records`,
    );
  }

  const served = Object.values(read.params).includes(LIVE_PARAM.SERVED);

  if (served && binding.serve === undefined)
    throw new Error(`the live read ${read.name} serves a param it binds nowhere`);
  const { delta, statements, ...answering } = binding;

  return {
    ...answering,
    declaration: read,
    name: read.name,
    params: EffectRecord.keys(read.params),
    statements: (params, past) => allBuilt(statements(params, past)),
    ...(delta === undefined ? undefined : { delta: boundDelta(read, delta) }),
  };
}

function boundDelta<Read extends AnyLiveRead>(
  read: Read,
  { page, statements, own, ...delta }: LiveDeltaBinding<Read>,
): BoundDelta<Read> {
  return {
    ...delta,
    own: ownParts(read, own),
    statements: (params, moved) => allBuilt(statements(params, moved)),
    ...(page === undefined
      ? undefined
      : {
          page: {
            ...page,
            statements: (params: LiveReadParams<Read>, parents: LivePage) =>
              allBuilt(page.statements(params, parents)),
          },
        }),
  };
}

export function liveReadRegistry(
  reads: readonly AnyBoundRead[],
): ReadonlyMap<LiveReadName, AnyBoundRead> {
  const registry = new Map<LiveReadName, AnyBoundRead>();

  for (const read of reads) {
    if (registry.has(read.name)) throw new Error(`the live read ${read.name} is bound twice`);
    registry.set(read.name, read);
  }

  return registry;
}
