export function driverLogin(name, occupied) {
  const parts = String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z0-9]+/g) || [];
  if (!parts.length) throw new Error('Motorista sem nome válido.');
  const base = `${parts[0]}.${parts.length > 1 ? parts.at(-1) : 'motorista'}`.slice(0, 100);
  let login = base, suffix = 2;
  while (occupied.has(login)) login = `${base}${suffix++}`;
  occupied.add(login);
  return login;
}
