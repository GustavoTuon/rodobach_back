import {tableName} from '../config.js';

export async function recordCargaValue(client, cargaId, previous, current, user) {
  // Values come from PostgreSQL NUMERIC columns, after its monetary rounding.
  if (previous !== null && Number(previous) === Number(current)) return;
  await client.query(`INSERT INTO ${tableName('carga_historico_valores')}
    (carga_id,valor_anterior,valor_novo,usuario_id,usuario_login) VALUES ($1,$2,$3,$4,$5)`,
  [cargaId,previous,current,user.id,user.login]);
}
