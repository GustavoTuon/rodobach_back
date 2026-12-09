const validKm = r => r.odometro != null && Number.isFinite(Number(r.odometro)) && Number(r.odometro) > 0;
export function fuelDays(rows) {
  const days = new Map();
  for (const row of rows) {
    if (!row.placa || !row.data) continue;
    const key = `${row.placa}|${row.data}`;
    if (!days.has(key)) days.set(key, { placa: row.placa, data: row.data, registros: [] });
    days.get(key).registros.push(row);
  }
  const previous = new Map();
  return [...days.values()].sort((a,b) => a.placa.localeCompare(b.placa) || a.data.localeCompare(b.data)).map(day => {
    const valid = day.registros.filter(validKm);
    day.menorKm = valid.length ? Math.min(...valid.map(r=>Number(r.odometro))) : null;
    day.maiorKm = valid.length ? Math.max(...valid.map(r=>Number(r.odometro))) : null;
    day.anterior = previous.get(day.placa) || null;
    // A day without a usable reading cannot establish a new odometer reference.
    if (valid.length) previous.set(day.placa, { data:day.data, menorKm:day.menorKm, maiorKm:day.maiorKm, registros:day.registros });
    return day;
  });
}

export function buildFuelKmAudit(rows, {startDate,endDate}) {
  const days = fuelDays(rows).filter(d=>d.data>=startDate && d.data<=endDate);
  const alerts = days.filter(d=>d.registros.some(r=>!validKm(r)) || (d.anterior && d.menorKm!=null && d.menorKm<d.anterior.maiorKm)).map(d=>({
    ...d,
    regressao: Boolean(d.anterior && d.menorKm!=null && d.menorKm<d.anterior.maiorKm),
    semKm: d.registros.filter(r=>!validKm(r)).length,
    diferenca: d.anterior && d.menorKm!=null ? d.menorKm-d.anterior.maiorKm : null,
  }));
  return {dias:days.length,veiculos:new Set(days.map(d=>d.placa)).size,diasComparaveis:days.filter(d=>d.anterior && d.menorKm!=null).length,semReferencia:days.filter(d=>!d.anterior).length,veiculosComAlerta:new Set(alerts.map(d=>d.placa)).size,regressoes:alerts.filter(d=>d.regressao).length,semKm:alerts.reduce((s,d)=>s+d.semKm,0),alertas:alerts};
}
