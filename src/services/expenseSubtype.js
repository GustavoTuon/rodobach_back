export const expenseSubtypes = {
  'Manutenção': ['Borracharia', 'Mecânica', 'Elétrica'],
  Outros: ['Agenciamento de carga', 'ICMS', 'Estacionamento', 'Pedágio'],
};

export function resolveExpenseSubtype(body, before) {
  const subtype = body.subtype ?? (body.service === before?.servico ? before.subtipo || '' : '');
  if (subtype && !expenseSubtypes[body.service]?.includes(subtype)) {
    throw Object.assign(new Error('Selecione um detalhamento válido para o tipo de despesa.'), {status: 400, statusCode: 400});
  }
  return subtype;
}
