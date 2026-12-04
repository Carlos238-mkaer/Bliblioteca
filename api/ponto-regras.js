// Regras do ponto eletrônico (usadas pelas rotas /api/ponto e /api/funcionarios)

export const FUSO_PONTO = 'America/Sao_Paulo';

export const TIPOS_PONTO = ['entrada', 'saida_intervalo', 'volta_intervalo', 'saida'];

export const ROTULOS_PONTO = {
  entrada: 'Entrada',
  saida_intervalo: 'Saída para intervalo',
  volta_intervalo: 'Volta do intervalo',
  saida: 'Saída'
};

// Um turno aberto (sem "saida") com mais de 16h é considerado esquecido:
// a próxima batida volta a ser uma "entrada".
export const HORAS_MAX_TURNO = 16;

// Dado o tipo da última batida, quais batidas são permitidas agora?
export function opcoesPermitidas(ultimoTipo) {
  switch (ultimoTipo) {
    case 'entrada': return ['saida_intervalo', 'saida'];
    case 'saida_intervalo': return ['volta_intervalo'];
    case 'volta_intervalo': return ['saida'];
    default: return ['entrada']; // sem batida anterior, ou turno já encerrado
  }
}

// Considera só a última batida que ainda pertence a um turno em andamento.
export function ultimoTipoValido(ultima, agora = new Date()) {
  if (!ultima) return null;
  const idadeHoras = (agora - new Date(ultima.registrado_em)) / 36e5;
  if (ultima.tipo === 'saida' || idadeHoras > HORAS_MAX_TURNO) return null;
  return ultima.tipo;
}

export const MATRICULA_VALIDA = /^[a-z0-9._-]{2,30}$/;
export const PIN_VALIDO = /^\d{4,8}$/;

export function normalizarMatricula(valor) {
  return String(valor || '').trim().toLowerCase();
}

// Primeiro IP de x-forwarded-for (a Vercel preenche esse cabeçalho)
export function ipDaRequisicao(req) {
  const xff = String(req.headers['x-forwarded-for'] || '');
  return xff.split(',')[0].trim() || null;
}

// Se PONTO_IPS_PERMITIDOS estiver definida na Vercel (ex.: "200.1.2.3,200.1.2.4"),
// só esses IPs podem bater ponto — útil para exigir que seja feito na própria biblioteca.
export function ipPermitido(req) {
  const lista = (process.env.PONTO_IPS_PERMITIDOS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (lista.length === 0) return true;
  return lista.includes(ipDaRequisicao(req));
}
