import test from 'node:test';
import assert from 'node:assert/strict';
import {clientPool} from '../src/db/clientPool.js';
import {reimbursementDocuments} from '../src/services/expenseReimbursementDocuments.js';

// Runs the actual search against inline fixtures on the read-only ERP connection.
test('reembolso inclui normal, complementar e orçamento, filtrando placa, série, período e cancelamento',{
  skip:process.env.EXPENSE_ERP_DB_TEST!=='1',
},async t=>{
  const query=clientPool.query.bind(clientPool);
  t.mock.method(clientPool,'query',(sql,args)=>query(`WITH fixture_docs AS (
    SELECT v.*,CURRENT_DATE AS dataemissaocon,1 AS clientecon FROM (VALUES
      (2,'1',100,900,2,0,'LXG-1J87',NULL::text),
      (2,'1',101,901,2,1,'LXG1J87',NULL),
      (2,'O',102,902,2,0,'LXG1J87','budget-key'),
      (2,'1',103,903,3,1,'LXG1J87',NULL),
      (2,'1',104,904,2,0,'AAA1234',NULL),
      (2,'X',105,905,2,0,'LXG1J87','another-budget'),
      (2,'OC',106,NULL,2,0,'LXG1J87',NULL)
    ) v(empresacon,seriecon,codigocon,numeroctecon,statuscon,tipoctecon,veiculocon,chaveorcamentocon)
    UNION ALL SELECT 2,'1',107,907,2,0,'LXG1J87',NULL,CURRENT_DATE-60,1
  ), fixture_clients AS (SELECT 1 AS codigocli,2 AS empresacli,'Cliente'::text AS nomecli)
  ${sql.replaceAll('logistica.conhecimentos','fixture_docs').replaceAll('gerais.clientes','fixture_clients')}`,args));
  try{
    const date=new Date().toISOString().slice(0,10);
    const rows=await reimbursementDocuments('LXG1J87',date);
    assert.deepEqual(rows.map(r=>r.code).sort(),['100','101','102','105','106']);
    assert.equal(rows.find(r=>r.code==='100').complementary,false);
    assert.equal(rows.find(r=>r.code==='101').complementary,true);
    for(const code of ['102','105','106']){
      const [budget]=await reimbursementDocuments('LXG1J87',date,code);
      assert.equal(budget.type,'Orçamento');assert.equal(budget.number,code);
    }
    assert.equal((await reimbursementDocuments('LXG1J87',date,'902')).length,0);
    assert.equal((await reimbursementDocuments('LXG1J87',date,'900'))[0].code,'100');
    assert.deepEqual((await reimbursementDocuments('LXG1J87',date,'',null,'O')).map(r=>r.code),['102']);
    assert.equal((await reimbursementDocuments('LXG1J87',date,'',{company:'2',series:'1',code:'103'})).length,0);
    assert.equal((await reimbursementDocuments('LXG1J87',date,'',{company:'2',series:'O',code:'102'}))[0].code,'102');
  }finally{await clientPool.end();}
});
