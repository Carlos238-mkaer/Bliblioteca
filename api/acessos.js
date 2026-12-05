// Acessos ao painel: só o DEV cria/remove "gestores de ponto" (contas que enxergam só a aba Ponto)

const EMAIL_VALIDO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default async function handler(req, res) {
  let lib;
  try {
    lib = await import('../lib/auth-admin.js');
  } catch (e) {
    console.error('Falha ao carregar lib/auth-admin.js:', e);
    return res.status(500).json({ erro: 'O verificador de administrador não pôde ser carregado', codigo: 'verificador_indisponivel', detalhe: e.message });
  }

  const quem = await lib.identificarUsuario(req, res);
  if (!quem) return;
  if (quem.papel !== 'dev') {
    return res.status(403).json({ erro: 'Esta função é exclusiva do administrador principal (dev).', codigo: 'somente_dev' });
  }

  try {
    const supabase = lib.obterClienteAdmin();

    if (req.method === 'GET') {
      const { data: linhas, error } = await supabase.from('admins').select('user_id, papel');
      if (error) {
        const semColuna = error.code === '42703' || /papel/i.test(error.message || '');
        return res.status(semColuna ? 409 : 500).json({
          erro: semColuna
            ? 'Falta rodar o arquivo permissoes.sql no SQL Editor do Supabase.'
            : 'Não foi possível listar os acessos',
          codigo: semColuna ? 'sem_papel' : 'falha_consulta_admins',
          detalhe: error.message
        });
      }
      const acessos = [];
      for (const l of linhas || []) {
        let email = null;
        try {
          const { data } = await supabase.auth.admin.getUserById(l.user_id);
          email = data && data.user ? data.user.email : null;
        } catch (e) { /* mostra sem e-mail */ }
        acessos.push({ user_id: l.user_id, email, papel: l.papel === 'dev' ? 'dev' : 'ponto', eu: l.user_id === quem.usuario.id });
      }
      acessos.sort((a, b) => (a.papel === b.papel ? String(a.email).localeCompare(String(b.email)) : a.papel === 'dev' ? -1 : 1));
      return res.status(200).json(acessos);
    }

    if (req.method === 'POST') {
      const email = String((req.body || {}).email || '').trim().toLowerCase();
      const senha = String((req.body || {}).senha || '');
      if (!EMAIL_VALIDO.test(email)) return res.status(400).json({ erro: 'Informe um e-mail válido' });
      if (senha.length < 8) return res.status(400).json({ erro: 'A senha deve ter pelo menos 8 caracteres' });

      const { data: criado, error: erroCriar } = await supabase.auth.admin.createUser({
        email, password: senha, email_confirm: true
      });
      if (erroCriar || !criado || !criado.user) {
        const jaExiste = /already|registered|exists/i.test((erroCriar && erroCriar.message) || '');
        return res.status(jaExiste ? 409 : 400).json({
          erro: jaExiste ? 'Já existe uma conta com este e-mail.' : 'Não foi possível criar a conta',
          detalhe: erroCriar ? erroCriar.message : undefined
        });
      }

      const { error: erroAdmin } = await supabase.from('admins').insert({ user_id: criado.user.id, papel: 'ponto' });
      if (erroAdmin) {
        // Desfaz a conta criada, para não deixar usuário "solto"
        try { await supabase.auth.admin.deleteUser(criado.user.id); } catch (e) {}
        const semColuna = erroAdmin.code === '42703' || /papel/i.test(erroAdmin.message || '');
        return res.status(500).json({
          erro: semColuna ? 'Falta rodar o arquivo permissoes.sql no SQL Editor do Supabase.' : 'Não foi possível liberar o acesso',
          detalhe: erroAdmin.message
        });
      }
      return res.status(201).json({ user_id: criado.user.id, email, papel: 'ponto' });
    }

    // Só mexe em contas "ponto": o dev nunca é alterado ou removido por aqui
    const userId = String((req.body || {}).user_id || req.query.user_id || '');
    if (req.method === 'PATCH' || req.method === 'DELETE') {
      if (!userId) return res.status(400).json({ erro: 'Conta inválida' });
      const { data: alvo, error: erroAlvo } = await supabase.from('admins').select('user_id, papel').eq('user_id', userId).maybeSingle();
      if (erroAlvo) return res.status(500).json({ erro: 'Não foi possível consultar a conta', detalhe: erroAlvo.message });
      if (!alvo) return res.status(404).json({ erro: 'Conta não encontrada' });
      if (alvo.papel === 'dev' || userId === quem.usuario.id) {
        return res.status(403).json({ erro: 'Contas de dev não podem ser alteradas ou removidas por aqui.' });
      }

      if (req.method === 'PATCH') {
        const senha = String((req.body || {}).senha || '');
        if (senha.length < 8) return res.status(400).json({ erro: 'A senha deve ter pelo menos 8 caracteres' });
        const { error } = await supabase.auth.admin.updateUserById(userId, { password: senha });
        if (error) return res.status(400).json({ erro: 'Não foi possível trocar a senha', detalhe: error.message });
        return res.status(200).json({ ok: true });
      }

      const { error: erroRemover } = await supabase.from('admins').delete().eq('user_id', userId);
      if (erroRemover) return res.status(500).json({ erro: 'Não foi possível remover o acesso', detalhe: erroRemover.message });
      try { await supabase.auth.admin.deleteUser(userId); } catch (e) { /* o acesso já foi removido */ }
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ erro: 'Método não permitido' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ erro: 'Erro ao processar os acessos', detalhe: e.message });
  }
}
