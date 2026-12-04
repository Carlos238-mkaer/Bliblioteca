import { neon } from '@neondatabase/serverless';
import bcrypt from 'bcryptjs';

const sql = neon(process.env.DATABASE_URL);

// Regras de validação
const MATRICULA_VALIDA = /^[a-z0-9._-]{2,30}$/;
const PIN_VALIDO = /^\d{4,8}$/;
const normalizarMatricula = (valor) => String(valor || '').trim().toLowerCase();

// Mesmo padrão de api/feedback.js: o verificador de admin só é carregado quando a rota o exige
async function verificarAdmin(req, res) {
  try {
    const { exigirAdmin } = await import('../lib/auth-admin.js');
    return await exigirAdmin(req, res);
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

// Gestão de funcionários: tudo aqui é só para o administrador
export default async function handler(req, res) {
  if (!(await verificarAdmin(req, res))) return;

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

    return res.status(405).json({ erro: 'Método não permitido' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ erro: 'Erro ao processar funcionários', detalhe: e.message });
  }
}
