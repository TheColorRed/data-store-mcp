import sql, { type ConnectionPool, type config as MSSQLConfig } from 'mssql';
import { SqlDataSource, type DatabasePayloadBase, type PayloadDescription } from '../../database-source.js';

/**
 * Microsoft SQL Server (mssql) data source implementation.
  /**
   * Establish a connection pool to the target MSSQL server.
   * @param config database configuration passed from the connection layer
   */
export class MSSQL<P extends DatabasePayloadBase> extends SqlDataSource<P> {
  /** Active connection pool instance */
  private connection!: ConnectionPool;
  private formatColumnDefinition(column: Record<string, any>): string {
    let type = String(column.DATA_TYPE);
    const length = column.CHARACTER_MAXIMUM_LENGTH;
    const precision = column.NUMERIC_PRECISION;
    const scale = column.NUMERIC_SCALE;

    if (
      length !== null &&
      length !== undefined &&
      ['char', 'varchar', 'nchar', 'nvarchar', 'binary', 'varbinary'].includes(type)
    ) {
      type += `(${length === -1 ? 'MAX' : length})`;
    } else if (precision !== null && precision !== undefined && ['decimal', 'numeric'].includes(type)) {
      type += `(${precision},${scale ?? 0})`;
    }

    if (column.IS_COMPUTED) {
      const comment = column.COLUMN_COMMENT ? ` /* ${String(column.COLUMN_COMMENT).replaceAll('*/', '* /')} */` : '';
      return `[${column.COLUMN_NAME}] AS ${column.COMPUTED_DEFINITION}${comment}`;
    }

    const identity = column.IS_IDENTITY ? ` IDENTITY(${column.IDENTITY_SEED},${column.IDENTITY_INCREMENT})` : '';
    const nullable = column.IS_NULLABLE === 'YES' ? 'NULL' : 'NOT NULL';
    const defaultValue = column.COLUMN_DEFAULT ? ` DEFAULT ${column.COLUMN_DEFAULT}` : '';
    const comment = column.COLUMN_COMMENT ? ` /* ${String(column.COLUMN_COMMENT).replaceAll('*/', '* /')} */` : '';
    return `[${column.COLUMN_NAME}] ${type}${identity} ${nullable}${defaultValue}${comment}`;
  }

  private buildCreateTableStatements(
    columns: Record<string, any>[],
    indexes: Record<string, any>[],
    foreignKeys: Record<string, any>[],
    checks: Record<string, any>[],
  ): { table: string; create_table: string }[] {
    const grouped = new Map<string, Record<string, any>[]>();
    for (const column of columns) {
      const key = `${column.TABLE_SCHEMA}.${column.TABLE_NAME}`;
      const tableColumns = grouped.get(key) ?? [];
      tableColumns.push(column);
      grouped.set(key, tableColumns);
    }

    const groupRows = (rows: Record<string, any>[]) => {
      const groupedRows = new Map<string, Record<string, any>[]>();
      for (const row of rows) {
        const key = `${row.TABLE_SCHEMA}.${row.TABLE_NAME}`;
        const tableRows = groupedRows.get(key) ?? [];
        tableRows.push(row);
        groupedRows.set(key, tableRows);
      }
      return groupedRows;
    };

    const indexGroups = groupRows(indexes);
    const foreignKeyGroups = groupRows(foreignKeys);
    const checkGroups = groupRows(checks);

    return Array.from(grouped, ([tableKey, tableColumns]) => {
      const firstColumn = tableColumns[0];
      const definitions = tableColumns
        .sort((a, b) => Number(a.ORDINAL_POSITION) - Number(b.ORDINAL_POSITION))
        .map(column => `  ${this.formatColumnDefinition(column)}`)
        .concat(
          (indexGroups.get(tableKey) ?? [])
            .filter(index => index.IS_PRIMARY_KEY || index.IS_UNIQUE_CONSTRAINT)
            .reduce((constraints: string[], index, _, rows) => {
              if (constraints.some(constraint => constraint.startsWith(`  CONSTRAINT [${index.INDEX_NAME}]`)))
                return constraints;
              const columnsForIndex = rows
                .filter(row => row.INDEX_NAME === index.INDEX_NAME && !row.IS_INCLUDED_COLUMN)
                .sort((a, b) => Number(a.KEY_ORDINAL) - Number(b.KEY_ORDINAL))
                .map(row => `[${row.COLUMN_NAME}]`)
                .join(', ');
              const kind = index.IS_PRIMARY_KEY ? 'PRIMARY KEY' : 'UNIQUE';
              const clustered = index.INDEX_TYPE === 1 ? ' CLUSTERED' : index.INDEX_TYPE === 2 ? ' NONCLUSTERED' : '';
              constraints.push(`  CONSTRAINT [${index.INDEX_NAME}] ${kind}${clustered} (${columnsForIndex})`);
              return constraints;
            }, []),
          (foreignKeyGroups.get(tableKey) ?? []).reduce((constraints: string[], foreignKey, _, rows) => {
            if (constraints.some(constraint => constraint.startsWith(`  CONSTRAINT [${foreignKey.FOREIGN_KEY_NAME}]`)))
              return constraints;
            const keyRows = rows
              .filter(row => row.FOREIGN_KEY_NAME === foreignKey.FOREIGN_KEY_NAME)
              .sort((a, b) => Number(a.CONSTRAINT_COLUMN_ID) - Number(b.CONSTRAINT_COLUMN_ID));
            const columns = keyRows.map(row => `[${row.COLUMN_NAME}]`).join(', ');
            const referencedColumns = keyRows.map(row => `[${row.REFERENCED_COLUMN_NAME}]`).join(', ');
            const actions = `${foreignKey.DELETE_ACTION !== 'NO_ACTION' ? ` ON DELETE ${foreignKey.DELETE_ACTION}` : ''}${foreignKey.UPDATE_ACTION !== 'NO_ACTION' ? ` ON UPDATE ${foreignKey.UPDATE_ACTION}` : ''}`;
            constraints.push(
              `  CONSTRAINT [${foreignKey.FOREIGN_KEY_NAME}] FOREIGN KEY (${columns}) REFERENCES [${foreignKey.REFERENCED_SCHEMA}].[${foreignKey.REFERENCED_TABLE}] (${referencedColumns})${actions}`,
            );
            return constraints;
          }, []),
          (checkGroups.get(tableKey) ?? []).map(
            check => `  CONSTRAINT [${check.CHECK_NAME}] CHECK ${check.DEFINITION}`,
          ),
        )
        .join(',\n');

      const tableIndexes = (indexGroups.get(tableKey) ?? [])
        .filter(index => !index.IS_PRIMARY_KEY && !index.IS_UNIQUE_CONSTRAINT)
        .reduce((statements: string[], index, _, rows) => {
          if (statements.some(statement => statement.includes(`INDEX [${index.INDEX_NAME}]`))) return statements;
          const indexRows = rows
            .filter(row => row.INDEX_NAME === index.INDEX_NAME && !row.IS_INCLUDED_COLUMN)
            .sort((a, b) => Number(a.KEY_ORDINAL) - Number(b.KEY_ORDINAL));
          const included = rows
            .filter(row => row.INDEX_NAME === index.INDEX_NAME && row.IS_INCLUDED_COLUMN)
            .map(row => `[${row.COLUMN_NAME}]`)
            .join(', ');
          const unique = index.IS_UNIQUE ? 'UNIQUE ' : '';
          const clustered = index.INDEX_TYPE === 1 ? 'CLUSTERED ' : index.INDEX_TYPE === 2 ? 'NONCLUSTERED ' : '';
          statements.push(
            `CREATE ${unique}${clustered}INDEX [${index.INDEX_NAME}] ON [${firstColumn.TABLE_SCHEMA}].[${firstColumn.TABLE_NAME}] (${indexRows.map(row => `[${row.COLUMN_NAME}]${row.IS_DESCENDING_KEY ? ' DESC' : ''}`).join(', ')})${included ? ` INCLUDE (${included})` : ''};`,
          );
          return statements;
        }, []);
      return {
        table: firstColumn.TABLE_NAME,
        create_table: `CREATE TABLE [${firstColumn.TABLE_SCHEMA}].[${firstColumn.TABLE_NAME}] (\n${definitions}\n)${tableIndexes.length ? `;\n${tableIndexes.join('\n')}` : ''}`,
      };
    });
  }

  private createRequest() {
    const request = this.connection.request();
    const params = this.payload.params as any[] | Record<string, any> | undefined;
    if (!params) return request;

    if (Array.isArray(params)) {
      params.forEach((value, index) => {
        request.input(`p${index + 1}`, value);
      });
      return request;
    }

    Object.entries(params).forEach(([key, value]) => {
      request.input(key, value);
    });

    return request;
  }
  describePayload(): PayloadDescription<DatabasePayloadBase> {
    return this.sqlPayloadInformation();
  }
  /**
   * Establish a connection pool to the target MSSQL server.
   * @param config - database configuration passed from the connection layer
   */
  async connect(): Promise<void> {
    this.connection = await sql.connect(this.connectionConfig.options as unknown as MSSQLConfig);
  }
  /**
   * Execute a raw SQL mutation and return the recordset.
   */
  async mutation(): Promise<any> {
    const sqlRequest = this.createRequest();
    if (!this.payload.sql) throw new Error(this.getPayloadMissingKeyError('sql'));
    const result = await sqlRequest.query(this.payload.sql);
    return result.recordset;
  }
  protected override buildPaginationSql(baseSql: string): {
    pagedSql: string;
    countSql: string;
    currentPage: number;
    pageSize: number;
  } {
    const payload = this.payload as DatabasePayloadBase;
    const size = typeof payload.pageSize === 'number' ? Math.max(1, Math.trunc(Math.abs(payload.pageSize))) : 20;
    const currentPage = typeof payload.page === 'number' ? Math.max(1, Math.trunc(Math.abs(payload.page))) : 1;
    const rowOffset = (currentPage - 1) * size;
    return {
      pagedSql: `${baseSql} ORDER BY (SELECT NULL) OFFSET ${rowOffset} ROWS FETCH NEXT ${size} ROWS ONLY`,
      countSql: `SELECT COUNT(*) AS total FROM (${baseSql}) AS _pagination_count`,
      currentPage,
      pageSize: size,
    };
  }
  /**
   * Run a SELECT query and return rows.
   */
  async select(): Promise<any> {
    if (!this.isSelect()) throw new Error(this.getPayloadInvalidValueError('sql'));
    if (!this.payload.sql) throw new Error(this.getPayloadMissingKeyError('sql'));
    const baseSql = this.payload.sql.trimEnd().replace(/;$/, '');
    if (this.shouldPaginate(baseSql)) {
      const { pagedSql, countSql, currentPage, pageSize } = this.buildPaginationSql(baseSql);
      const [pagedResult, countResult] = await Promise.all([
        this.connection.request().query(pagedSql),
        this.connection.request().query(countSql),
      ]);
      const totalRows = Number(countResult.recordset[0]?.total ?? 0);
      return this.assemblePaginationResult(pagedResult.recordset, totalRows, currentPage, pageSize);
    }
    const sqlRequest = this.createRequest();
    const result = await sqlRequest.query(this.payload.sql);
    return result.recordset;
  }
  /**
   * Execute an INSERT statement and return the resulting recordset.
   */
  async insert(): Promise<any> {
    if (!this.isInsert()) throw new Error(this.getPayloadInvalidValueError('sql'));
    if (!this.payload.sql) throw new Error(this.getPayloadMissingKeyError('sql'));
    const sqlRequest = this.createRequest();
    const result = await sqlRequest.query(this.payload.sql);
    return result.recordset;
  }
  /**
   * Execute an UPDATE statement and return the resulting recordset.
   */
  async update(): Promise<any> {
    if (!this.isUpdate()) throw new Error(this.getPayloadInvalidValueError('sql'));
    if (!this.payload.sql) throw new Error(this.getPayloadMissingKeyError('sql'));
    const sqlRequest = this.createRequest();
    const result = await sqlRequest.query(this.payload.sql);
    return result.recordset;
  }
  /**
   * Execute a DELETE statement and return the resulting recordset.
   */
  async delete(): Promise<any> {
    if (!this.isDelete()) throw new Error(this.getPayloadInvalidValueError('sql'));
    if (!this.payload.sql) throw new Error(this.getPayloadMissingKeyError('sql'));
    const sqlRequest = this.createRequest();
    const result = await sqlRequest.query(this.payload.sql);
    return result.recordset;
  }
  /**
   * Return column information for a table using INFORMATION_SCHEMA.
   */
  async showSchema(): Promise<any> {
    const listTables = this.payload.listTables;
    const listProcedures = this.payload.listProcedures;
    const listFunctions = this.payload.listFunctions;
    const listViews = this.payload.listViews;
    const listTriggers = this.payload.listTriggers;

    if (listTables || listProcedures || listFunctions || listViews || listTriggers) {
      const result = await Promise.all([
        listTables &&
          this.connection.query(
            `SELECT t.TABLE_NAME AS [table], ep.value AS comment FROM INFORMATION_SCHEMA.TABLES t JOIN sys.objects o ON o.object_id = OBJECT_ID(t.TABLE_SCHEMA + '.' + t.TABLE_NAME) AND o.is_ms_shipped = 0 LEFT JOIN sys.extended_properties ep ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description' WHERE t.TABLE_TYPE = 'BASE TABLE' AND t.TABLE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')`,
          ),
        listProcedures &&
          this.connection.query(
            `SELECT r.ROUTINE_NAME AS [procedure], ep.value AS comment FROM INFORMATION_SCHEMA.ROUTINES r JOIN sys.objects o ON o.object_id = OBJECT_ID(r.ROUTINE_SCHEMA + '.' + r.ROUTINE_NAME) AND o.is_ms_shipped = 0 LEFT JOIN sys.extended_properties ep ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description' WHERE r.ROUTINE_TYPE = 'PROCEDURE' AND r.ROUTINE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')`,
          ),
        listFunctions &&
          this.connection.query(
            `SELECT r.ROUTINE_NAME AS [function], ep.value AS comment FROM INFORMATION_SCHEMA.ROUTINES r JOIN sys.objects o ON o.object_id = OBJECT_ID(r.ROUTINE_SCHEMA + '.' + r.ROUTINE_NAME) AND o.is_ms_shipped = 0 LEFT JOIN sys.extended_properties ep ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description' WHERE r.ROUTINE_TYPE = 'FUNCTION' AND r.ROUTINE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')`,
          ),
        listViews &&
          this.connection.query(
            `SELECT v.TABLE_NAME AS [view], ep.value AS comment FROM INFORMATION_SCHEMA.VIEWS v JOIN sys.objects o ON o.object_id = OBJECT_ID(v.TABLE_SCHEMA + '.' + v.TABLE_NAME) AND o.is_ms_shipped = 0 LEFT JOIN sys.extended_properties ep ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description' WHERE v.TABLE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')`,
          ),
        listTriggers &&
          this.connection.query(
            `SELECT t.name AS [trigger], ep.value AS comment FROM sys.triggers t JOIN sys.objects o ON o.object_id = t.object_id AND o.is_ms_shipped = 0 LEFT JOIN sys.extended_properties ep ON ep.major_id = t.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description' WHERE t.parent_class = 1`,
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
        res => res.recordset,
      );
    }

    const tableFilter = this.payload.tableName ? ' AND TABLE_NAME = @table' : '';
    const [tables, routines, views, triggers, indexes, foreignKeys, checks] = await Promise.all([
      this.connection
        .request()
        .input('table', sql.VarChar, this.payload.tableName ?? '')
        .query(
          `SELECT c.TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, c.CHARACTER_MAXIMUM_LENGTH, c.NUMERIC_PRECISION, c.NUMERIC_SCALE, c.IS_NULLABLE, c.COLUMN_DEFAULT, c.ORDINAL_POSITION, ep.value AS COLUMN_COMMENT, CAST(COLUMNPROPERTY(sc.object_id, sc.name, 'IsIdentity') AS bit) AS IS_IDENTITY, ic.seed_value AS IDENTITY_SEED, ic.increment_value AS IDENTITY_INCREMENT, CAST(sc.is_computed AS bit) AS IS_COMPUTED, cc.definition AS COMPUTED_DEFINITION
           FROM INFORMATION_SCHEMA.COLUMNS c
           JOIN sys.objects o ON o.object_id = OBJECT_ID(c.TABLE_SCHEMA + '.' + c.TABLE_NAME)
             AND o.type = 'U'
             AND o.is_ms_shipped = 0
           JOIN sys.columns sc ON sc.object_id = o.object_id AND sc.name = c.COLUMN_NAME
           LEFT JOIN sys.identity_columns ic ON ic.object_id = sc.object_id AND ic.column_id = sc.column_id
           LEFT JOIN sys.computed_columns cc ON cc.object_id = sc.object_id AND cc.column_id = sc.column_id
           LEFT JOIN sys.extended_properties ep ON ep.major_id = sc.object_id AND ep.minor_id = sc.column_id AND ep.name = 'MS_Description'
           WHERE TABLE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')
             AND EXISTS (
               SELECT 1 FROM sys.objects o
               WHERE o.object_id = OBJECT_ID(c.TABLE_SCHEMA + '.' + c.TABLE_NAME)
                 AND o.type = 'U'
                 AND o.is_ms_shipped = 0
             )${tableFilter}
           ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`,
        ),
      this.connection.request().query(
        `SELECT r.ROUTINE_SCHEMA, r.ROUTINE_NAME, r.ROUTINE_TYPE, OBJECT_DEFINITION(OBJECT_ID(QUOTENAME(r.ROUTINE_SCHEMA) + '.' + QUOTENAME(r.ROUTINE_NAME))) AS create_definition
         FROM INFORMATION_SCHEMA.ROUTINES r
         JOIN sys.objects o ON o.object_id = OBJECT_ID(r.ROUTINE_SCHEMA + '.' + r.ROUTINE_NAME)
           AND o.is_ms_shipped = 0
         WHERE r.ROUTINE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')`,
      ),
      this.connection.request().query(
        `SELECT v.TABLE_SCHEMA, v.TABLE_NAME, OBJECT_DEFINITION(OBJECT_ID(QUOTENAME(v.TABLE_SCHEMA) + '.' + QUOTENAME(v.TABLE_NAME))) AS create_definition
         FROM INFORMATION_SCHEMA.VIEWS v
         JOIN sys.objects o ON o.object_id = OBJECT_ID(v.TABLE_SCHEMA + '.' + v.TABLE_NAME)
           AND o.is_ms_shipped = 0
         WHERE v.TABLE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')`,
      ),
      this.connection.request().query(
        `SELECT t.name AS trigger_name, OBJECT_DEFINITION(t.object_id) AS create_definition
         FROM sys.triggers t
         JOIN sys.objects o ON o.object_id = t.object_id AND o.is_ms_shipped = 0
         WHERE t.parent_class = 1`,
      ),
      this.connection.request().query(
        `SELECT s.name AS TABLE_SCHEMA, t.name AS TABLE_NAME, i.name AS INDEX_NAME, i.type AS INDEX_TYPE, i.is_primary_key AS IS_PRIMARY_KEY, i.is_unique_constraint AS IS_UNIQUE_CONSTRAINT, i.is_unique AS IS_UNIQUE, ic.key_ordinal AS KEY_ORDINAL, ic.is_included_column AS IS_INCLUDED_COLUMN, ic.is_descending_key AS IS_DESCENDING_KEY, c.name AS COLUMN_NAME
         FROM sys.tables t
         JOIN sys.schemas s ON s.schema_id = t.schema_id
         JOIN sys.indexes i ON i.object_id = t.object_id AND i.index_id > 0
         JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
         JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
         WHERE t.is_ms_shipped = 0`,
      ),
      this.connection.request().query(
        `SELECT ps.name AS TABLE_SCHEMA, pt.name AS TABLE_NAME, fk.name AS FOREIGN_KEY_NAME, pc.name AS COLUMN_NAME, rs.name AS REFERENCED_SCHEMA, rt.name AS REFERENCED_TABLE, rc.name AS REFERENCED_COLUMN_NAME, fkc.constraint_column_id AS CONSTRAINT_COLUMN_ID, fk.delete_referential_action_desc AS DELETE_ACTION, fk.update_referential_action_desc AS UPDATE_ACTION
         FROM sys.foreign_keys fk
         JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
         JOIN sys.tables pt ON pt.object_id = fk.parent_object_id
         JOIN sys.schemas ps ON ps.schema_id = pt.schema_id
         JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
         JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id
         JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
         JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
         WHERE fk.is_ms_shipped = 0`,
      ),
      this.connection.request().query(
        `SELECT s.name AS TABLE_SCHEMA, t.name AS TABLE_NAME, cc.name AS CHECK_NAME, cc.definition AS DEFINITION
         FROM sys.check_constraints cc
         JOIN sys.tables t ON t.object_id = cc.parent_object_id
         JOIN sys.schemas s ON s.schema_id = t.schema_id
         WHERE cc.is_ms_shipped = 0 AND t.is_ms_shipped = 0`,
      ),
    ]);

    const tableDefinitions = this.buildCreateTableStatements(
      tables.recordset,
      indexes.recordset,
      foreignKeys.recordset,
      checks.recordset,
    );
    if (this.payload.tableName) return tableDefinitions[0] ?? {};

    return [
      ...tableDefinitions,
      ...routines.recordset.map((routine: Record<string, any>) =>
        routine.ROUTINE_TYPE === 'PROCEDURE'
          ? { procedure: routine.ROUTINE_NAME, create_procedure: routine.create_definition ?? '' }
          : { function: routine.ROUTINE_NAME, create_function: routine.create_definition ?? '' },
      ),
      ...views.recordset.map((view: Record<string, any>) => ({
        view: view.TABLE_NAME,
        create_view: view.create_definition ?? '',
      })),
      ...triggers.recordset.map((trigger: Record<string, any>) => ({
        trigger: trigger.trigger_name,
        create_trigger: trigger.create_definition ?? '',
      })),
    ];
  }
  /** Close the connection pool gracefully. */
  async close(): Promise<void> {
    if (!this.connection) return;
    await this.safeClose(
      async () => await this.connection.close(),
      () => (this.connection as any).close?.(),
      2000,
    );
  }
}
