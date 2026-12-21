import test from 'node:test';
import assert from 'node:assert/strict';
import {assignPortal, stopsFor, validateEvent} from '../src/services/portalStops.js';

const load={id:'71',paradas:[{tipo_parada:'entrega',endereco:'Rua A'}],documentos:[{id:'8',numero:'102'}]};

test('a mudança de endereço invalida apenas a parada alterada',()=>{
  const before=stopsFor(load);
  const after=stopsFor({...load,paradas:[{...load.paradas[0],endereco:'Rua B'}]});
  assert.notEqual(before[1].chave,after[1].chave);
  assert.equal(before[2].chave,after[2].chave);
  assert.throws(()=>validateEvent(after.find(s=>s.chave===before[1].chave),{}),/roteiro mudou/);
});

test('protege a sequência das confirmações',()=>{
  const [pickup,delivery]=stopsFor(load);
  assert.throws(()=>validateEvent(pickup,{situacao:'descarga'}),/entrega/);
  assert.throws(()=>validateEvent(delivery,{situacao:'problema',relato:' '}),/Descreva/);
  delivery.evento={situacao:'descarga',instante:'2026-12-21T12:00Z'};
  assert.throws(()=>validateEvent(delivery,{situacao:'cheguei',instante:'2026-12-21T11:59Z'}),/recente/);
  delivery.evento.situacao='concluida';
  assert.throws(()=>validateEvent(delivery,{situacao:'cheguei'}),/concluída/);
});

test('permite nova imagem da entrega apenas para CT-e devolvido',()=>{
  const [pickup,delivery]=stopsFor(structuredClone(load));
  const body={situacao:'canhoto',documentoId:'8',foto:'jpeg'};
  assert.throws(()=>validateEvent(pickup,body),/CT-e/);
  assert.throws(()=>validateEvent(delivery,{...body,documentoId:'9'}),/CT-e/);
  delivery.entregue=true;
  for(const revisao of [null,'aceito','devolvido']){
    delivery.documentos[0].envio={revisao};
    if(revisao==='devolvido')assert.equal(validateEvent(delivery,body).numero,'102');
    else assert.throws(()=>validateEvent(delivery,body),/enviado/);
  }
});

test('troca de placa remove vínculo antigo e grava histórico',async()=>{
  const calls=[];
  const db={query:async(_,args)=>calls.push(args)};
  await assignPortal(db,5,{placa:'ABC1D23'},9,{placa_veiculo:'XYZ1234',motorista_usuario_id:7});
  assert.deepEqual(calls,[[5,null],[5,7,null,9]]);
});

test('rejeita conta incompatível antes de alterar viagem',async()=>{
  const db={query:async(_,args)=>{assert.deepEqual(args,[7,'terceiro']);return {rows:[]};}};
  await assert.rejects(assignPortal(db,5,{placa:'ABC1D23',tipoPropriedade:'TERCEIRO',portalUserId:7},9),/disponível/);
});
