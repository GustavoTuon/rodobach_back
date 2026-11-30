export function applyCargasListPeriod(query,column,values,where) {
  const start=query.dateFrom,end=query.dateTo;
  const valid=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&value>='0001-01-01'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
  if((start&&!valid(start))||(end&&!valid(end))||(start&&end&&start>end))throw Object.assign(new Error('Informe um período válido: a data inicial deve ser anterior ou igual à final.'),{statusCode:400});
  if(start){values.push(start);where.push(`${column}>=$${values.length}::date`);}
  if(end){values.push(end);where.push(`${column}<($${values.length}::date + INTERVAL '1 day')`);}
}
