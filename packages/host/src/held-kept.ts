import { Clock, Effect, Option, Schema } from "effect";
import type { LocalDatabaseConnection } from "./local-database.js";

interface HeldKeptName {
  readonly read: string;
  readonly version: number;
  readonly key: string;
}

export interface HeldKeptStore {
  readonly loaded: (name: HeldKeptName) => Effect.Effect<string | undefined>;
  readonly kept: (name: HeldKeptName, json: string, bound: HeldKeptBound) => Effect.Effect<void>;
  readonly forgotten: (name: Omit<HeldKeptName, "version">) => Effect.Effect<void>;
}

export interface HeldKept<Key, Rows> {
  readonly loaded: (key: Key) => Effect.Effect<Rows | undefined>;
  readonly keep: (key: Key, rows: Rows) => Effect.Effect<void>;
  readonly forget: (key: Key) => Effect.Effect<void>;
  readonly shared?: boolean | undefined;
}

interface HeldKeptBound {
  readonly entries: number;
  readonly characters: number;
}

export const HELD_KEPT_CHARACTERS_EACH = 256 * 1024;

const HELD_KEPT_CHARACTERS = 16 * 1024 * 1024;

const keptRowSchema = Schema.Struct({ version: Schema.Number, json: Schema.String });

const decodeKeptRows = Schema.decodeUnknownSync(Schema.Array(keptRowSchema));

const sizedRowSchema = Schema.Struct({
  read: Schema.String,
  key: Schema.String,
  size: Schema.Number,
});

const decodeSizedRows = Schema.decodeUnknownSync(Schema.Array(sizedRowSchema));

function tried<A>(step: () => A, fallback: A): Effect.Effect<A> {
  return Effect.try(step).pipe(
    Effect.catch((failure) =>
      Effect.as(
        Effect.logWarning(`a kept held read was not read or written: ${failure._tag}`),
        fallback,
      ),
    ),
  );
}

export function localHeldKept(connection: LocalDatabaseConnection): HeldKeptStore {
  return {
    loaded: ({ read, version, key }) =>
      tried(() => {
        const [row] = decodeKeptRows(
          connection
            .prepare("SELECT version, json FROM held_read WHERE read = ? AND key = ?")
            .all(read, key),
        );

        if (row === undefined) return undefined;

        if (row.version !== version) {
          connection.prepare("DELETE FROM held_read WHERE read = ? AND key = ?").run(read, key);

          return undefined;
        }

        return row.json;
      }, undefined),
    kept: ({ read, version, key }, json, { entries, characters }) =>
      Effect.flatMap(Clock.currentTimeMillis, (at) =>
        tried(() => {
          if (json.length > characters) {
            connection.prepare("DELETE FROM held_read WHERE read = ? AND key = ?").run(read, key);

            return;
          }

          connection
            .prepare(
              "INSERT OR REPLACE INTO held_read (read, key, version, at, json) VALUES (?, ?, ?, ?, ?)",
            )
            .run(read, key, version, at, json);
          connection
            .prepare(
              "DELETE FROM held_read WHERE read = ? AND key NOT IN (SELECT key FROM held_read WHERE read = ? ORDER BY at DESC LIMIT ?)",
            )
            .run(read, read, entries);

          const sized = decodeSizedRows(
            connection
              .prepare("SELECT read, key, length(json) AS size FROM held_read ORDER BY at DESC")
              .all(),
          );

          const dropped = connection.prepare("DELETE FROM held_read WHERE read = ? AND key = ?");
          let total = 0;

          for (const row of sized) {
            total += row.size;

            if (total > HELD_KEPT_CHARACTERS) dropped.run(row.read, row.key);
          }
        }, undefined),
      ),
    forgotten: ({ read, key }) =>
      tried(() => {
        connection.prepare("DELETE FROM held_read WHERE read = ? AND key = ?").run(read, key);
      }, undefined),
  };
}

export function keptHeld<Key, Rows, Kept>(
  store: HeldKeptStore,
  options: {
    readonly read: string;
    readonly version: number;
    readonly entries: number;
    readonly characters?: number | undefined;
    readonly keyOf: (key: Key) => string;
    readonly schema: Schema.Codec<Kept, unknown>;
    readonly keptOf: (rows: Rows) => Kept;
    readonly rowsOf: (kept: Kept) => Rows;
  },
): HeldKept<Key, Rows> {
  const codec = Schema.fromJsonString(options.schema);
  const decode = Schema.decodeOption(codec);
  const encode = Schema.encodeOption(codec);

  const nameOf = (key: Key): HeldKeptName => ({
    read: options.read,
    version: options.version,
    key: options.keyOf(key),
  });

  return {
    loaded: (key) =>
      Effect.map(store.loaded(nameOf(key)), (json) =>
        json === undefined
          ? undefined
          : Option.getOrUndefined(Option.map(decode(json), options.rowsOf)),
      ),
    keep: (key, rows) =>
      Effect.suspend(() =>
        Option.match(encode(options.keptOf(rows)), {
          onNone: () => Effect.void,
          onSome: (json) =>
            store.kept(nameOf(key), json, {
              entries: options.entries,
              characters: options.characters ?? HELD_KEPT_CHARACTERS_EACH,
            }),
        }),
      ),
    forget: (key) => Effect.suspend(() => store.forgotten(nameOf(key))),
  };
}
