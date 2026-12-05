import { neon } from '@neondatabase/serverless';
import { createHash, randomBytes } from 'node:crypto';

const sql = neon(process.env.DATABASE_URL);

// ---------- Tempo real (Supabase Realtime Broadcast) ----------
// Os canais têm nome impossível de adivinhar (derivado de um segredo do servidor) e só
// carregam um "aviso" vazio: quem recebe busca os dados de verdade pela API, com autenticação.
const SEGREDO = process.env.TEMPO_REAL_SEGREDO || process.env.DATABASE_URL || 'segredo-local';
const canalSecreto = (nome) =>
  'bib-' + createHash('sha256').update(nome + '|' + SEGREDO).digest('hex').slice(0, 24);

async function transmitir(canal, evento, payload = {}) {
  const url = process.env.SUPABASE_URL;
  const chave = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !chave) return;
  const controle = new AbortController();
  const timer = setTimeout(() => controle.abort(), 2000);
  try {
    const resp = await fetch(`${url}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: { apikey: chave, Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ topic: canal, event: evento, payload, private: false }] }),
      signal: controle.signal
    });
    if (!resp.ok) console.error('Realtime: o aviso não foi aceito', resp.status);
  } catch (e) {
    // Sem tempo real o site continua funcionando (as telas também consultam de tempos em tempos)
    console.error('Realtime indisponível:', e.message);
  } finally {
    clearTimeout(timer);
  }
}

const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');
const primeiroNome = (nome) => String(nome || '').trim().split(/\s+/)[0] || '';

const MAX_TEXTO = 1000;
const DIAS_VALIDADE_APARELHO = 90;

// Funcionários "online" = última batida de ponto é entrada ou volta do intervalo (nas últimas 16h)
async function atendentesOnline() {
  return sql`
    SELECT f.id, f.nome
    FROM funcionarios f
    JOIN LATERAL (
      SELECT tipo, registrado_em FROM registros_ponto r
      WHERE r.funcionario_id = f.id ORDER BY r.registrado_em DESC LIMIT 1
    ) u ON true
    WHERE f.ativo AND u.tipo IN ('entrada', 'volta_intervalo')
      AND u.registrado_em > now() - interval '16 hours'
  `;
}

function textoValido(valor) {
  const texto = String(valor || '').replace(/\r/g, '').trim();
  return texto && texto.length <= MAX_TEXTO ? texto : null;
}

function normalizarMensagens(linhas) {
  return linhas.map(m => ({
    id: Number(m.id),
    autor: m.autor,
    nome: m.autor === 'funcionario' ? primeiroNome(m.autor_nome) : null,
    texto: m.texto,
    criada_em: m.criada_em
  }));
}

// ---------- Visitante (identificado pelo token da conversa) ----------
async function conversaDoVisitante(token) {
  if (!token) return null;
  const [c] = await sql`
    SELECT c.id, c.nome, c.status, c.funcionario_id, f.nome AS atendente
    FROM conversas_chat c LEFT JOIN funcionarios f ON f.id = c.funcionario_id
    WHERE c.token_hash = ${hashToken(token)}
  `;
  return c || null;
}

// ---------- Funcionário (identificado pelo aparelho vinculado no ponto) ----------
async function autenticarStaff(req, res) {
  const aparelho = String((req.body || {}).aparelho || '');
  if (!aparelho) {
    res.status(401).json({ erro: 'Entre com matrícula e PIN.', codigo: 'aparelho_invalido' });
    return null;
  }
  const [func] = await sql`
    SELECT f.id, f.nome, f.ativo, a.id AS aparelho_id
    FROM aparelhos_ponto a JOIN funcionarios f ON f.id = a.funcionario_id
    WHERE a.token_hash = ${hashToken(aparelho)}
      AND a.ultimo_uso > now() - make_interval(days => ${DIAS_VALIDADE_APARELHO})
  `;
  if (!func || !func.ativo) {
    res.status(401).json({ erro: 'Este aparelho não está mais vinculado. Entre com matrícula e PIN.', codigo: 'aparelho_invalido' });
    return null;
  }
  await sql`UPDATE aparelhos_ponto SET ultimo_uso = now() WHERE id = ${func.aparelho_id} AND ultimo_uso < now() - interval '1 hour'`;
  return func;
}

async function estaTrabalhando(funcionarioId) {
  const lista = await atendentesOnline();
  return lista.some(a => String(a.id) === String(funcionarioId));
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ erro: 'Método não permitido' });

  const b = req.body || {};
  const depois = Number.isInteger(Number(b.depois)) ? Number(b.depois) : 0;

  try {
    switch (b.acao) {

      // ===== Visitante =====
      case 'disponibilidade': {
        const online = await atendentesOnline();
        return res.status(200).json({ online: online.length });
      }

      case 'iniciar': {
        const online = await atendentesOnline();
        if (online.length === 0) {
          return res.status(409).json({ erro: 'Nenhum atendente está online agora.', codigo: 'sem_atendente' });
        }
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null;
        const [{ n }] = await sql`
          SELECT count(*)::int AS n FROM conversas_chat
          WHERE ip = ${ip} AND criada_em > now() - interval '1 hour'
        `;
        if (ip && n >= 5) {
          return res.status(429).json({ erro: 'Muitas conversas iniciadas. Tente de novo mais tarde.' });
        }
        const nome = String(b.nome || '').trim().slice(0, 40) || 'Visitante';
        const primeira = b.texto ? textoValido(b.texto) : null;
        if (b.texto && !primeira) return res.status(400).json({ erro: `A mensagem deve ter até ${MAX_TEXTO} caracteres.` });

        await sql`DELETE FROM conversas_chat WHERE atualizada_em < now() - interval '30 days'`;

        const token = randomBytes(32).toString('hex');
        const [conversa] = await sql`
          INSERT INTO conversas_chat (token_hash, nome, ip) VALUES (${hashToken(token)}, ${nome}, ${ip})
          RETURNING id
        `;
        await sql`INSERT INTO mensagens_chat (conversa_id, autor, texto)
                  VALUES (${conversa.id}, 'sistema', 'Conversa iniciada. Um atendente vai responder em instantes.')`;
        if (primeira) {
          await sql`INSERT INTO mensagens_chat (conversa_id, autor, texto) VALUES (${conversa.id}, 'cliente', ${primeira})`;
        }
        await transmitir(canalSecreto('atendimento'), 'atualizar', { conversa_id: Number(conversa.id) });
        return res.status(201).json({ token, canal: canalSecreto('conv:' + conversa.id) });
      }

      case 'mensagens': {
        const c = await conversaDoVisitante(b.token);
        if (!c) return res.status(404).json({ erro: 'Conversa não encontrada.', codigo: 'conversa_invalida' });
        const msgs = await sql`
          SELECT m.id, m.autor, m.texto, m.criada_em, f.nome AS autor_nome
          FROM mensagens_chat m LEFT JOIN funcionarios f ON f.id = m.funcionario_id
          WHERE m.conversa_id = ${c.id} AND m.id > ${depois}
          ORDER BY m.id LIMIT 200
        `;
        const online = await atendentesOnline();
        return res.status(200).json({
          status: c.status,
          atendente: c.atendente ? primeiroNome(c.atendente) : null,
          atendentes_online: online.length,
          canal: canalSecreto('conv:' + c.id),
          mensagens: normalizarMensagens(msgs)
        });
      }

      case 'enviar': {
        const c = await conversaDoVisitante(b.token);
        if (!c) return res.status(404).json({ erro: 'Conversa não encontrada.', codigo: 'conversa_invalida' });
        if (c.status === 'encerrada') return res.status(409).json({ erro: 'Esta conversa foi encerrada.', codigo: 'encerrada' });
        const texto = textoValido(b.texto);
        if (!texto) return res.status(400).json({ erro: `Escreva uma mensagem de até ${MAX_TEXTO} caracteres.` });
        const [{ n }] = await sql`
          SELECT count(*)::int AS n FROM mensagens_chat
          WHERE conversa_id = ${c.id} AND autor = 'cliente' AND criada_em > now() - interval '1 minute'
        `;
        if (n >= 10) return res.status(429).json({ erro: 'Você está enviando mensagens rápido demais. Aguarde um instante.' });

        const [m] = await sql`INSERT INTO mensagens_chat (conversa_id, autor, texto) VALUES (${c.id}, 'cliente', ${texto}) RETURNING id`;
        await sql`UPDATE conversas_chat SET atualizada_em = now() WHERE id = ${c.id}`;
        await transmitir(canalSecreto('atendimento'), 'atualizar', { conversa_id: Number(c.id) });
        return res.status(201).json({ id: Number(m.id) });
      }

      case 'encerrar': {
        const c = await conversaDoVisitante(b.token);
        if (!c) return res.status(404).json({ erro: 'Conversa não encontrada.', codigo: 'conversa_invalida' });
        if (c.status !== 'encerrada') {
          await sql`UPDATE conversas_chat SET status = 'encerrada', atualizada_em = now() WHERE id = ${c.id}`;
          await sql`INSERT INTO mensagens_chat (conversa_id, autor, texto) VALUES (${c.id}, 'sistema', 'O cliente encerrou a conversa.')`;
          await transmitir(canalSecreto('atendimento'), 'atualizar', { conversa_id: Number(c.id) });
        }
        return res.status(200).json({ ok: true });
      }

      // ===== Funcionário =====
      case 'staff_listar': {
        const func = await autenticarStaff(req, res);
        if (!func) return;
        const conversas = await sql`
          SELECT c.id, c.nome, c.status, c.funcionario_id, f.nome AS atendente, c.criada_em, c.atualizada_em,
            (SELECT m.texto FROM mensagens_chat m WHERE m.conversa_id = c.id AND m.autor <> 'sistema' ORDER BY m.id DESC LIMIT 1) AS ultima,
            (SELECT m.autor FROM mensagens_chat m WHERE m.conversa_id = c.id AND m.autor <> 'sistema' ORDER BY m.id DESC LIMIT 1) AS ultima_autor,
            (SELECT m.id FROM mensagens_chat m WHERE m.conversa_id = c.id AND m.autor <> 'sistema' ORDER BY m.id DESC LIMIT 1) AS ultima_id
          FROM conversas_chat c LEFT JOIN funcionarios f ON f.id = c.funcionario_id
          WHERE c.status <> 'encerrada'
          ORDER BY (c.status = 'aguardando') DESC, c.atualizada_em DESC
          LIMIT 50
        `;
        return res.status(200).json({
          funcionario: { id: Number(func.id), nome: func.nome, trabalhando: await estaTrabalhando(func.id) },
          canal: canalSecreto('atendimento'),
          conversas: conversas.map(c => ({
            id: Number(c.id), nome: c.nome, status: c.status,
            minha: c.funcionario_id !== null && String(c.funcionario_id) === String(func.id),
            atendente: c.atendente ? primeiroNome(c.atendente) : null,
            ultima: c.ultima, ultima_autor: c.ultima_autor, ultima_id: c.ultima_id === null ? null : Number(c.ultima_id),
            criada_em: c.criada_em, atualizada_em: c.atualizada_em
          }))
        });
      }

      case 'staff_mensagens': {
        const func = await autenticarStaff(req, res);
        if (!func) return;
        const cid = Number(b.conversa_id);
        const [c] = await sql`
          SELECT c.id, c.nome, c.status, c.funcionario_id, f.nome AS atendente
          FROM conversas_chat c LEFT JOIN funcionarios f ON f.id = c.funcionario_id WHERE c.id = ${cid}
        `;
        if (!c) return res.status(404).json({ erro: 'Conversa não encontrada.' });
        const msgs = await sql`
          SELECT m.id, m.autor, m.texto, m.criada_em, f.nome AS autor_nome
          FROM mensagens_chat m LEFT JOIN funcionarios f ON f.id = m.funcionario_id
          WHERE m.conversa_id = ${cid} AND m.id > ${depois}
          ORDER BY m.id LIMIT 200
        `;
        return res.status(200).json({
          conversa: {
            id: Number(c.id), nome: c.nome, status: c.status,
            minha: c.funcionario_id !== null && String(c.funcionario_id) === String(func.id),
            atendente: c.atendente ? primeiroNome(c.atendente) : null
          },
          mensagens: normalizarMensagens(msgs)
        });
      }

      case 'staff_enviar': {
        const func = await autenticarStaff(req, res);
        if (!func) return;
        if (!(await estaTrabalhando(func.id))) {
          return res.status(403).json({ erro: 'Bata o ponto de entrada para atender clientes.', codigo: 'fora_do_expediente' });
        }
        const cid = Number(b.conversa_id);
        const texto = textoValido(b.texto);
        if (!texto) return res.status(400).json({ erro: `Escreva uma mensagem de até ${MAX_TEXTO} caracteres.` });

        const [c] = await sql`SELECT id, status, funcionario_id FROM conversas_chat WHERE id = ${cid}`;
        if (!c) return res.status(404).json({ erro: 'Conversa não encontrada.' });
        if (c.status === 'encerrada') return res.status(409).json({ erro: 'Esta conversa já foi encerrada.', codigo: 'encerrada' });
        if (c.funcionario_id !== null && String(c.funcionario_id) !== String(func.id)) {
          return res.status(409).json({ erro: 'Outro atendente já está nesta conversa.', codigo: 'ocupada' });
        }

        if (c.funcionario_id === null) {
          // Assume a conversa (se duas pessoas tentarem ao mesmo tempo, só uma consegue)
          const assumida = await sql`
            UPDATE conversas_chat SET funcionario_id = ${func.id}, status = 'em_atendimento', atualizada_em = now()
            WHERE id = ${cid} AND funcionario_id IS NULL AND status <> 'encerrada' RETURNING id
          `;
          if (assumida.length === 0) return res.status(409).json({ erro: 'Outro atendente já está nesta conversa.', codigo: 'ocupada' });
          await sql`INSERT INTO mensagens_chat (conversa_id, autor, texto)
                    VALUES (${cid}, 'sistema', ${primeiroNome(func.nome) + ' entrou na conversa.'})`;
        } else {
          await sql`UPDATE conversas_chat SET atualizada_em = now() WHERE id = ${cid}`;
        }

        const [m] = await sql`
          INSERT INTO mensagens_chat (conversa_id, autor, funcionario_id, texto)
          VALUES (${cid}, 'funcionario', ${func.id}, ${texto}) RETURNING id
        `;
        await transmitir(canalSecreto('conv:' + cid), 'atualizar', {});
        await transmitir(canalSecreto('atendimento'), 'atualizar', { conversa_id: cid });
        return res.status(201).json({ id: Number(m.id) });
      }

      case 'staff_encerrar': {
        const func = await autenticarStaff(req, res);
        if (!func) return;
        const cid = Number(b.conversa_id);
        const encerrada = await sql`
          UPDATE conversas_chat SET status = 'encerrada', atualizada_em = now()
          WHERE id = ${cid} AND status <> 'encerrada' AND (funcionario_id IS NULL OR funcionario_id = ${func.id})
          RETURNING id
        `;
        if (encerrada.length === 0) return res.status(409).json({ erro: 'Não foi possível encerrar esta conversa.' });
        await sql`INSERT INTO mensagens_chat (conversa_id, autor, texto)
                  VALUES (${cid}, 'sistema', 'Atendimento encerrado. Obrigado por falar com a gente!')`;
        await transmitir(canalSecreto('conv:' + cid), 'atualizar', {});
        await transmitir(canalSecreto('atendimento'), 'atualizar', { conversa_id: cid });
        return res.status(200).json({ ok: true });
      }

      default:
        return res.status(400).json({ erro: 'Ação inválida' });
    }
  } catch (e) {
    console.error(e);
    const faltaTabela = e && e.code === '42P01';
    const tabela = ((e && e.message || '').match(/relation "([^"]+)"/) || [])[1] || 'do chat';
    return res.status(500).json({
      erro: faltaTabela
        ? `Falta criar a tabela "${tabela}" no banco (rode o arquivo ponto-completo.sql no SQL Editor do Neon).`
        : 'Erro ao processar o chat',
      detalhe: e.message
    });
  }
}
