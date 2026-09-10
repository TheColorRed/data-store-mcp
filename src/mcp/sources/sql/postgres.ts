import { Client, type ClientConfig } from 'pg';
import { SqlDataSource, type DatabasePayloadBase, type PayloadDescription } from '../../database-source.js';

function generateShowCreateTable(tableName: string, schemaName: string = 'public') {
  return `WITH vars AS (
    SELECT
        '${schemaName}'::text AS target_schema, -- Set your SCHEMA name here
        '${tableName}'::text AS target_table     -- Set your TABLE name here
),
table_info AS (
    SELECT
        (target_schema || '.' || target_table)::regclass AS table_oid,
        target_schema AS schema_name,
        target_table AS table_name
    FROM vars
),
column_data AS (
    SELECT
        a.attname AS col_name,
        format_type(a.atttypid, a.atttypmod) AS data_type,
        CASE
            WHEN a.attnotnull THEN 'NOT NULL'
            ELSE 'NULL'
        END AS null_status,
        COALESCE(
            'DEFAULT ' || pg_get_expr(d.adbin, d.adrelid),
            ''
        ) AS def_value,
        a.attnum,
        pg_catalog.col_description(
            table_info.table_oid,
            a.attnum
        ) AS col_comment
    FROM pg_catalog.pg_attribute AS a
    CROSS JOIN table_info
    LEFT JOIN pg_catalog.pg_attrdef AS d
        ON a.attrelid = d.adrelid
        AND a.attnum = d.adnum
    WHERE a.attrelid = table_info.table_oid
        AND a.attnum > 0
        AND NOT a.attisdropped
    ORDER BY a.attnum
),
constraint_data AS (
    SELECT
        '    CONSTRAINT '
        || conname
        || ' '
        || pg_get_constraintdef(oid) AS con_definition
    FROM pg_catalog.pg_constraint
    CROSS JOIN table_info
    WHERE conrelid = table_info.table_oid
        AND contype IN ('p', 'f', 'u', 'c')
),
-- Combine columns and constraints safely into individual rows.
table_lines AS (
    SELECT
        '    '
        || quote_ident(col_name)
        || ' '
        || data_type
        || ' '
        || null_status
        || ' '
        || def_value AS line
    FROM column_data

    UNION ALL

    SELECT
        con_definition
    FROM constraint_data
),
-- Aggregate table body first so it never multiplies.
aggregated_table_body AS (
    SELECT
        string_agg(line, ',' || chr(10)) AS body_text
    FROM table_lines
),
-- Aggregate column comments first so they never multiply.
aggregated_comments AS (
    SELECT
        string_agg(
            'COMMENT ON COLUMN '
            || quote_ident(table_info.schema_name)
            || '.'
            || quote_ident(table_info.table_name)
            || '.'
            || quote_ident(col_name)
            || ' IS '
            || quote_literal(col_comment)
            || ';',
            chr(10)
        ) AS comments_text
    FROM column_data
    CROSS JOIN table_info
    WHERE col_comment IS NOT NULL
)
-- Bring it all together safely: one row joined to one row.
SELECT
    'CREATE TABLE '
    || quote_ident(vars.target_schema)
    || '.'
    || quote_ident(vars.target_table)
    || ' ('
    || chr(10)
    || aggregated_table_body.body_text
    || chr(10)
    || ');'
    || COALESCE(
        chr(10)
        || chr(10)
        || aggregated_comments.comments_text,
        ''
    ) AS show_create_table
FROM vars
CROSS JOIN aggregated_table_body
CROSS JOIN aggregated_comments;`;
}

/**
 * Postgres data source implementation using `pg`.
 *
 * Provides basic SQL execution methods and a helper to inspect table schema
 * and indexes via information_schema and pg_indexes.
 */
export class Postgres extends SqlDataSource {
  /** The active PG client instance (not connected until connect() is called) */
  private connection!: Client;
  private runQuery(sql: string) {
    const params = this.payload.params;
    if (Array.isArray(params)) return this.connection.query(sql, params);
    return this.connection.query(sql);
  }
  describePayload(): PayloadDescription<DatabasePayloadBase> {
    return this.sqlPayloadInformation();
  }
  /** Store client configuration and prepare a Client instance.
   * @param config connection configuration containing ClientConfig in options
   */
  async connect(): Promise<void> {
    this.connection = new Client(this.connectionConfig.options as ClientConfig);
    try {
      await this.connection.connect();
    } catch (error) {
      throw error;
    }
  }
  /**
   * Execute an arbitrary SQL statement and return the driver result.
   */
  async mutation(): Promise<any> {
    try {
      if (!this.payload.sql) throw new Error(this.getPayloadMissingKeyError('sql'));
      const result = await this.runQuery(this.payload.sql);
      console.error('mutation success');
      return result;
    } catch (error) {
      throw new Error((error as Error).message);
    }
  }
  /**
   * Run a SELECT query and return the driver result.
   */
  async select(): Promise<any> {
    if (!this.isSelect()) throw new Error(this.getPayloadInvalidValueError('sql'));
    if (!this.payload.sql) throw new Error(this.getPayloadMissingKeyError('sql'));
    const baseSql = this.payload.sql.trimEnd().replace(/;$/, '');
    if (this.shouldPaginate(baseSql)) {
      const { pagedSql, countSql, currentPage, pageSize } = this.buildPaginationSql(baseSql);
      const [pagedResult, countResult] = await Promise.all([this.runQuery(pagedSql), this.runQuery(countSql)]);
      const totalRows = Number(countResult.rows[0]?.total ?? 0);
      return this.assemblePaginationResult(pagedResult.rows, totalRows, currentPage, pageSize);
    }
    const result = await this.runQuery(baseSql);
    return result.rows;
  }
  /**
   * Execute an INSERT statement.
   */
  async insert(): Promise<any> {
    if (!this.isInsert()) throw new Error(this.getPayloadInvalidValueError('sql'));
    if (!this.payload.sql) throw new Error(this.getPayloadMissingKeyError('sql'));
    const result = await this.runQuery(this.payload.sql);
    return result;
  }
  /**
   * Execute an UPDATE statement.
   */
  async update(): Promise<any> {
    if (!this.isUpdate()) throw new Error(this.getPayloadInvalidValueError('sql'));
    if (!this.payload.sql) throw new Error(this.getPayloadMissingKeyError('sql'));
    const result = await this.runQuery(this.payload.sql);
    return result;
  }
  /**
   * Execute a DELETE statement.
   */
  async delete(): Promise<any> {
    if (!this.isDelete()) throw new Error(this.getPayloadInvalidValueError('sql'));
    if (!this.payload.sql) throw new Error(this.getPayloadMissingKeyError('sql'));
    const result = await this.runQuery(this.payload.sql);
    return result;
  }
  async #getShowCreateTable(tableName: string, schemaName: string = 'public') {
    const result = await this.connection.query(generateShowCreateTable(tableName, schemaName));
    const tableResult = this.buildSchemaResult([result], [[true, 'table']], res => res.rows);
    return tableResult?.['table']?.[0] ?? {};
  }
  /**
   * Return column and index information for a given table.
   */
  async showSchema(): Promise<any> {
    const tableName = this.payload.tableName ?? '';
    const listTables = this.payload.listTables;
    const listProcedures = this.payload.listProcedures;
    const listFunctions = this.payload.listFunctions;
    const listViews = this.payload.listViews;
    const listTriggers = this.payload.listTriggers;

    if (listTables || listProcedures || listFunctions || listViews || listTriggers) {
      const result = await Promise.all([
        listTables &&
          this.connection.query(
            `SELECT t.table_schema, t.table_name, obj_description(c.oid, 'pg_class') AS table_comment FROM information_schema.tables t JOIN pg_class c ON c.relname = t.table_name JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.table_schema WHERE t.table_type = 'BASE TABLE' AND t.table_schema NOT IN ('pg_catalog', 'information_schema') AND t.table_schema NOT LIKE 'pg_toast%'`,
          ),
        listProcedures &&
          this.connection.query(
            `SELECT r.routine_schema, r.routine_name, obj_description(p.oid, 'pg_proc') AS routine_comment FROM information_schema.routines r JOIN pg_proc p ON p.proname = r.routine_name JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = r.routine_schema WHERE r.routine_type = 'PROCEDURE' AND r.routine_schema NOT IN ('pg_catalog', 'information_schema')`,
          ),
        listFunctions &&
          this.connection.query(
            `SELECT r.routine_schema, r.routine_name, obj_description(p.oid, 'pg_proc') AS routine_comment FROM information_schema.routines r JOIN pg_proc p ON p.proname = r.routine_name JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = r.routine_schema WHERE r.routine_type = 'FUNCTION' AND r.routine_schema NOT IN ('pg_catalog', 'information_schema')`,
          ),
        listViews &&
          this.connection.query(
            `SELECT v.table_schema, v.table_name, obj_description(c.oid, 'pg_class') AS view_comment, v.is_updatable FROM information_schema.views v JOIN pg_class c ON c.relname = v.table_name JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = v.table_schema WHERE v.table_schema NOT IN ('pg_catalog', 'information_schema') AND v.table_schema NOT LIKE 'pg_toast%'`,
          ),
        listTriggers &&
          this.connection.query(
            `SELECT trigger_schema, trigger_name, event_manipulation, event_object_table, action_statement, action_timing FROM information_schema.triggers WHERE trigger_schema NOT IN ('pg_catalog', 'information_schema') AND trigger_schema NOT LIKE 'pg_toast%'`,
          ),
      ]);
      return this.buildSchemaResult(
        result,
        [
          [listTables, 'tables'],
          [listProcedures, 'procedures'],
          [listFunctions, 'functions'],
          [listViews, 'views'],
          [listTriggers, 'triggers'],
        ],
        res => res.rows,
      );
    }

    const currentSchema = await this.connection.query('SELECT current_schema()');
    const schemaName = currentSchema.rows[0].current_schema;

    // If a specific relation name is provided, return its create statement.
    // Otherwise, return the create statements for all supported objects in the current schema.
    if (tableName) {
      const relation = await this.connection.query(
        `SELECT c.oid, c.relkind
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm')`,
        [schemaName, tableName],
      );
      const relationType = relation.rows[0]?.relkind;
      if (relationType === 'v' || relationType === 'm') {
        const createView = await this.connection.query(
          `SELECT
             CASE WHEN $3 = 'm' THEN 'CREATE MATERIALIZED VIEW ' ELSE 'CREATE OR REPLACE VIEW ' END ||
             quote_ident($1) || '.' || quote_ident($2) || ' AS' || chr(10) ||
             pg_get_viewdef($4::oid, true) || ';' AS show_create_view`,
          [schemaName, tableName, relationType, relation.rows[0].oid],
        );
        return createView.rows[0] ?? {};
      }
      return await this.#getShowCreateTable(tableName, schemaName);
    }

    const [getTables, getRoutines, getViews, getTriggers] = await Promise.all([
      this.connection.query(
        `SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
        [schemaName],
      ),
      this.connection.query(
        `SELECT p.proname AS routine_name, p.prokind, pg_get_functiondef(p.oid) AS create_routine
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = $1 AND p.prokind IN ('f', 'p')`,
        [schemaName],
      ),
      this.connection.query(
        `SELECT c.relname AS view_name,
                'CREATE OR REPLACE VIEW ' || quote_ident(n.nspname) || '.' || quote_ident(c.relname) ||
                ' AS' || chr(10) || pg_get_viewdef(c.oid, true) || ';' AS create_view
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind = 'v'`,
        [schemaName],
      ),
      this.connection.query(
        `SELECT t.tgname AS trigger_name, pg_get_triggerdef(t.oid, true) || ';' AS create_trigger
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND NOT t.tgisinternal`,
        [schemaName],
      ),
    ]);
    return await Promise.all(
      [
        getTables.rows.map(async table => ({
          table: table.table_name,
          create_table: (await this.#getShowCreateTable(table.table_name, table.table_schema)).show_create_table,
        })),
        getRoutines.rows.map(routine =>
          routine.prokind === 'p'
            ? { procedure: routine.routine_name, create_procedure: routine.create_routine }
            : { function: routine.routine_name, create_function: routine.create_routine },
        ),
        getViews.rows.map(view => ({ view: view.view_name, create_view: view.create_view })),
        getTriggers.rows.map(trigger => ({
          trigger: trigger.trigger_name,
          create_trigger: trigger.create_trigger,
        })),
      ].flat(),
    );
  }
  /** Close the client connection gracefully. */
  async close(): Promise<void> {
    if (!this.connection) return;
    await this.safeClose(
      async () => await this.connection.end(),
      () => (this.connection as any).destroy?.(),
      2000,
    );
  }
}
