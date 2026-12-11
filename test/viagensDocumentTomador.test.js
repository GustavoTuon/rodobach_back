import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { clientPool } from '../src/db/clientPool.js';
import { viagensRouter } from '../src/routes/viagens.js';

// Opt-in: executes the actual search SQL against inline fixtures, using only
// a read-only ERP connection. No ERP tables are read or modified.
test('document search resolves every payer role, company and missing registration', {
  skip: process.env.RUN_ERP_SQL_TESTS !== 'true',
}, async t => {
  const query = clientPool.query.bind(clientPool);
  t.after(() => clientPool.end());
  const fixtures = `WITH
    conhecimentos AS (
      SELECT 2 AS empresacon, role.serie AS seriecon, 1355 AS codigocon,
        DATE '2026-12-08' AS dataemissaocon, ''::text AS chavectecon,
        ''::text AS chaveorcamentocon, 'RYI6H21'::text AS veiculocon,
        0 AS statuscon, role.tipo AS tomadorservicoctecon,
        6224 AS clientecon, 6226 AS expedidorcon, 6227 AS recebedorcon,
        6225 AS destinatariocon, role.outros AS tomadorservicooutroscon
      FROM (VALUES ('0',0,6230),('1',1,6230),('2',2,6230),('3',3,6230),
        ('O',4,6230),('missing',4,NULL),('unknown',9,6230),
        ('null',NULL,6230),('unregistered',4,9999)) role(serie,tipo,outros)
    ), clientes(empresacli,codigocli,nomecli,fantasiacli) AS (
      VALUES (1,6224,'FARICAR','TRANSPORTADORA MAE DO CEU'),
        (1,6226,'EXPEDIDOR','APELIDO EXPEDIDOR'),
        (1,6227,'','RECEBEDOR'),(1,6225,'DESTINATARIO','APELIDO DESTINATARIO'),
        (1,6230,'FARINGA MATRIZ',NULL),(2,6230,'FARINGA NUTRICAO ANIMAL LTDA',NULL)
    ), conhecimentosnotasfiscais AS (
      SELECT NULL::integer AS empresacnf,NULL::text AS seriecnf,
        NULL::integer AS codigocnf,NULL::integer AS notafiscalcnf,
        NULL::text AS chavenfecnf WHERE FALSE
    )`;
  t.mock.method(clientPool, 'query', (sql, params) => query(
    fixtures + sql.replaceAll('logistica.conhecimentosnotasfiscais', 'conhecimentosnotasfiscais')
      .replaceAll('logistica.conhecimentos', 'conhecimentos')
      .replaceAll('gerais.clientes', 'clientes'), params,
  ));
  const app = express();
  app.use(viagensRouter);
  for (const filters of [{q:'1355'}, {placa:'RYI6H21',data:'2026-12-08'}]) {
    const response = await request(app).get('/viagens/documentos-financeiros').query(filters).expect(200);
    const items = response.body.items || response.body;
    assert.equal(items.length, 9);
    const names = Object.fromEntries(items.map(item => [item.serie, item.cliente]));
    assert.deepEqual(names, {
      '0':'FARICAR', '1':'EXPEDIDOR', '2':'RECEBEDOR', '3':'DESTINATARIO',
      O:'FARINGA NUTRICAO ANIMAL LTDA', missing:'Tomador nao informado',
      unknown:'Tomador nao informado', null:'Tomador nao informado',
      unregistered:'Tomador nao informado',
    });
    assert.ok(items.every(item => item.notasDocumentos.length === 0));
  }
});
