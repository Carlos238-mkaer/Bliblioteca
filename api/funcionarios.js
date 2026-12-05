import { neon } from '@neondatabase/serverless';
import bcrypt from 'bcryptjs';

const sql = neon(process.env.DATABASE_URL);

// Regras de validação
const MATRICULA_VALIDA = /^[a-z0-9._-]{2,30}$/;
const PIN_VALIDO = /^\d{4,8}$/;
const normalizarMatricula = (valor) => String(valor || '').trim().toLowerCase();

// Mesmo padrão de api/feedback.js: o verificador só é carregado quando a rota o exige
async function exigir(req, res, funcao) {
  try {
    const lib = await import('../lib/auth-admin.js');
    return await lib[funcao](req, res);
  } catch (e) {
    console.error('Falha ao carregar lib/auth-admin.js:', e);
    res.status(500).json({
      erro: 'O verificador de administrador não pôde ser carregado no servidor',
      codigo: 'verificador_indisponivel',
      detalhe: e.message
    });
    return false;
  }
}
const verificarAcessoPonto = (req, res) => exigir(req, res, 'exigirAcessoPonto'); // dev ou gestor de ponto
const verificarDev = (req, res) => exigir(req, res, 'exigirAdmin');               // só dev

// Explica, em português, quando falta criar uma tabela no banco
function erroDeBanco(e) {
  if (e && e.code === '42P01') {
    const tabela = ((e.message || '').match(/relation "([^"]+)"/) || [])[1] || 'do ponto';
    return `Falta criar a tabela "${tabela}" no banco (rode o arquivo ponto-completo.sql no SQL Editor do Neon).`;
  }
  return 'Erro ao processar funcionários';
}


// Se o funcionário estava atendendo alguém e for excluído/desativado, a conversa volta para a fila
async function devolverConversasParaFila(funcionarioId) {
  try {
    const afetadas = await sql`
      UPDATE conversas_chat SET funcionario_id = NULL, status = 'aguardando', atualizada_em = now()
      WHERE funcionario_id = ${funcionarioId} AND status = 'em_atendimento' RETURNING id
    `;
    for (const c of afetadas) {
      await sql`INSERT INTO mensagens_chat (conversa_id, autor, texto)
                VALUES (${c.id}, 'sistema', 'O atendente não está mais disponível. Outra pessoa da equipe continuará o atendimento em instantes.')`;
    }
  } catch (e) {
    console.error('Não foi possível devolver as conversas para a fila:', e.message);
  }
}

// Gestão de funcionários: tudo aqui é só para o administrador
export default async function handler(req, res) {
  // Excluir é destrutivo: só o dev. O resto (listar, cadastrar, PIN, ativar) o gestor de ponto também faz.
  if (req.method === 'DELETE') {
    if (!(await verificarDev(req, res))) return;
  } else if (!(await verificarAcessoPonto(req, res))) return;

  try {
    if (req.method === 'GET') {
      const lista = await sql`
        SELECT id, nome, matricula, ativo, criado_em
        FROM funcionarios
        ORDER BY ativo DESC, nome
      `;
      return res.status(200).json(lista);
    }

    if (req.method === 'POST') {
      const nome = String((req.body || {}).nome || '').trim();
      const matricula = normalizarMatricula((req.body || {}).matricula);
      const pin = String((req.body || {}).pin || '');

      if (!nome) return res.status(400).json({ erro: 'Informe o nome' });
      if (!MATRICULA_VALIDA.test(matricula)) {
        return res.status(400).json({ erro: 'A matrícula deve ter de 2 a 30 caracteres (letras, números, ponto, hífen ou _)' });
      }
      if (!PIN_VALIDO.test(pin)) {
        return res.status(400).json({ erro: 'O PIN deve ter de 4 a 8 números' });
      }

      const pin_hash = await bcrypt.hash(pin, 10);
      const [novo] = await sql`
        INSERT INTO funcionarios (nome, matricula, pin_hash)
        VALUES (${nome}, ${matricula}, ${pin_hash})
        ON CONFLICT (matricula) DO NOTHING
        RETURNING id, nome, matricula, ativo
      `;
      if (!novo) return res.status(409).json({ erro: 'Já existe um funcionário com esta matrícula' });
      return res.status(201).json(novo);
    }

    if (req.method === 'PATCH') {
      const { id, ativo, pin, revogar_aparelhos } = req.body || {};
      const funcionarioId = Number(id);
      if (!Number.isInteger(funcionarioId)) return res.status(400).json({ erro: 'Funcionário inválido' });

      if (typeof ativo === 'boolean') {
        await sql`UPDATE funcionarios SET ativo = ${ativo} WHERE id = ${funcionarioId}`;
        if (!ativo) await devolverConversasParaFila(funcionarioId);
      }
      if (revogar_aparelhos === true) {
        await sql`DELETE FROM aparelhos_ponto WHERE funcionario_id = ${funcionarioId}`;
      }
      if (pin !== undefined) {
        if (!PIN_VALIDO.test(String(pin))) {
          return res.status(400).json({ erro: 'O PIN deve ter de 4 a 8 números' });
        }
        const pin_hash = await bcrypt.hash(String(pin), 10);
        // Novo PIN também destrava a conta
        await sql`
          UPDATE funcionarios
          SET pin_hash = ${pin_hash}, tentativas = 0, bloqueado_ate = NULL
          WHERE id = ${funcionarioId}
        `;
        await sql`DELETE FROM aparelhos_ponto WHERE funcionario_id = ${funcionarioId}`;
      }
      return res.status(200).json({ ok: true });
    }

    if (req.method === 'DELETE') {
      const funcionarioId = Number((req.body || {}).id || req.query.id);
      if (!Number.isInteger(funcionarioId)) return res.status(400).json({ erro: 'Funcionário inválido' });
      // As batidas e os aparelhos dele são apagados junto; as conversas do chat apenas perdem o nome do atendente
      await devolverConversasParaFila(funcionarioId);
      const apagado = await sql`DELETE FROM funcionarios WHERE id = ${funcionarioId} RETURNING id, nome`;
      if (apagado.length === 0) return res.status(404).json({ erro: 'Funcionário não encontrado' });
      return res.status(200).json({ ok: true, nome: apagado[0].nome });
    }

    return res.status(405).json({ erro: 'Método não permitido' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ erro: erroDeBanco(e), detalhe: e.message });
  }
}
