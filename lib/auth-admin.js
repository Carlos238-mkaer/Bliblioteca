import { createClient } from '@supabase/supabase-js';

let clienteAdmin = null;

// O cliente é criado só quando precisa (e não ao carregar o arquivo), para que uma
// variável faltando na Vercel não derrube o resto do site.
export function obterClienteAdmin() {
  if (clienteAdmin) return clienteAdmin;

  const url = process.env.SUPABASE_URL;
  const chave = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !chave) {
    const erro = new Error('Faltam as variáveis SUPABASE_URL e/ou SUPABASE_SERVICE_ROLE_KEY na Vercel');
    erro.codigo = 'servidor_sem_configuracao';
    throw erro;
  }

  clienteAdmin = createClient(url, chave, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  return clienteAdmin;
}

// Descobre QUEM está fazendo o pedido e qual é o papel dele na tabela "admins":
//   'dev'   -> acesso total ao painel
//   'ponto' -> só a aba Ponto
// Se não der para identificar, já responde com o erro e devolve null (a rota deve parar).
// Toda resposta de erro leva "codigo" (curto) e, quando útil, "detalhe" (o motivo).
export async function identificarUsuario(req, res) {
  const cabecalho = req.headers.authorization || '';
  const token = cabecalho.startsWith('Bearer ') ? cabecalho.slice(7).trim() : '';

  if (!token) {
    res.status(401).json({ erro: 'Entre como administrador para continuar', codigo: 'sem_login' });
    return null;
  }

  try {
    const supabase = obterClienteAdmin();

    // 1. O token é de uma sessão válida do Supabase?
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data || !data.user) {
      res.status(401).json({
        erro: 'Sessão inválida ou expirada. Entre novamente.',
        codigo: 'sessao_invalida',
        detalhe: error ? error.message : undefined
      });
      return null;
    }

    // 2. Essa pessoa está na lista de administradores? Com qual papel?
    let consulta = await supabase
      .from('admins').select('user_id, papel').eq('user_id', data.user.id).maybeSingle();

    // Se a coluna "papel" ainda não existe (permissoes.sql não foi executado),
    // todo administrador continua sendo "dev" — assim ninguém perde o acesso por engano.
    if (consulta.error && (consulta.error.code === '42703' || /papel/i.test(consulta.error.message || ''))) {
      consulta = await supabase.from('admins').select('user_id').eq('user_id', data.user.id).maybeSingle();
      if (consulta.data) consulta.data.papel = 'dev';
    }

    if (consulta.error) {
      console.error('Erro ao consultar a tabela admins:', consulta.error);
      res.status(500).json({
        erro: 'Não foi possível consultar a lista de administradores',
        codigo: 'falha_consulta_admins',
        detalhe: consulta.error.message
      });
      return null;
    }

    if (!consulta.data) {
      res.status(403).json({
        erro: 'Esta conta não tem permissão de administrador',
        codigo: 'nao_admin'
      });
      return null;
    }

    // Qualquer valor diferente de "dev" é tratado como o papel mais restrito
    return { usuario: data.user, papel: consulta.data.papel === 'dev' ? 'dev' : 'ponto' };
  } catch (e) {
    console.error(e);
    res.status(500).json({
      erro: e.codigo === 'servidor_sem_configuracao' ? e.message : 'Erro ao verificar a permissão',
      codigo: e.codigo || 'erro_inesperado',
      detalhe: e.codigo ? undefined : e.message
    });
    return null;
  }
}

// Só o DEV passa. É o que protege pagamentos, compras, livros, banners, camaleão etc.
// (todas as rotas que já usavam exigirAdmin ficam restritas ao dev automaticamente)
export async function exigirAdmin(req, res) {
  const quem = await identificarUsuario(req, res);
  if (!quem) return false;
  if (quem.papel !== 'dev') {
    res.status(403).json({
      erro: 'Esta função é exclusiva do administrador principal (dev).',
      codigo: 'somente_dev'
    });
    return false;
  }
  return true;
}

// Dev OU gestor de ponto: usado só pelas rotas do ponto eletrônico.
export async function exigirAcessoPonto(req, res) {
  return !!(await identificarUsuario(req, res));
}
