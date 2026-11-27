const normalizeArgs = (args = []) => args.map((value) => (value === undefined ? null : value));

const bindStatement = (db, sql, args = []) => {
  const statement = db.prepare(sql);
  const normalized = normalizeArgs(args);
  return normalized.length ? statement.bind(...normalized) : statement;
};

/**
 * Compatibility adapter for routes being ported from the LibSQL wrapper.
 * It intentionally exposes rows/rowsAffected/lastInsertRowid in the shape
 * used by the existing Express routes while executing against D1 bindings.
 */
export function createD1Db(d1) {
  if (!d1 || typeof d1.prepare !== 'function') {
    throw new Error('D1 binding is required');
  }

  return {
    async execute(statement) {
      const sql = typeof statement === 'string' ? statement : statement?.sql;
      if (!sql || typeof sql !== 'string') throw new Error('SQL statement is required');
      const args = typeof statement === 'string' ? [] : statement.args || [];
      const bound = bindStatement(d1, sql, args);
      const isRead = /^\s*(SELECT|PRAGMA|WITH\b.*\bSELECT|EXPLAIN)\b/i.test(sql);

      if (isRead) {
        const result = await bound.all();
        return {
          rows: result.results || [],
          columns: result.meta?.columns || [],
          rowsAffected: 0,
          lastInsertRowid: null,
          meta: result.meta || {}
        };
      }

      const result = await bound.run();
      return {
        rows: [],
        columns: [],
        rowsAffected: Number(result.meta?.changes || 0),
        lastInsertRowid: result.meta?.last_row_id ?? null,
        meta: result.meta || {}
      };
    },

    async batch(statements) {
      const prepared = statements.map((statement) => {
        const sql = typeof statement === 'string' ? statement : statement?.sql;
        const args = typeof statement === 'string' ? [] : statement.args || [];
        return bindStatement(d1, sql, args);
      });
      return d1.batch(prepared);
    }
  };
}
