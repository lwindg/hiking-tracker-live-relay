import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const migratedRelayDatabase = (testContext, beforeMigration = () => {}) => {
  const sqlite = new DatabaseSync(':memory:');
  testContext.after(() => sqlite.close());
  const directory = new URL('../migrations/', import.meta.url);
  readdirSync(directory).filter((file) => file.endsWith('.sql')).sort().forEach((file) => {
    beforeMigration(file, sqlite);
    sqlite.exec(readFileSync(new URL(file, directory), 'utf8'));
  });
  return {
    prepare: (sql) => ({
      bind: (...args) => {
        const statement = sqlite.prepare(sql);
        return {
          first: () => statement.get(...args) ?? null,
          all: () => ({ results: statement.all(...args) }),
          run: () => statement.run(...args),
        };
      },
    }),
    batch: async (statements) => {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.all());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
};
