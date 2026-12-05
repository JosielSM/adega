# Auditoria técnica da Adega

Revisão iniciada sobre o commit `a761665`. O escopo inclui vendas, pré-vendas, caixa, recebimentos, clientes, estoque, relatórios, catálogo público, autenticação, publicação, dependências e recuperação de dados. A inspeção reuniu leitura do código e das migrações, testes locais e consultas de disponibilidade aos endpoints públicos.

## Achados corrigidos

| Prioridade | Área | Achado e correção |
| --- | --- | --- |
| Alta | Sessão entre abas | Ao entrar em outra aba, a interface podia manter modais e dados visuais da conta anterior enquanto buscava o novo estado. A troca agora passa pela mesma limpeza de sessão usada na saída, com descarte do carrinho e fechamento dos diálogos. |
| Alta | Catálogo público | Um endereço poderia mudar durante a verificação do pedido, e o WhatsApp receberia o endereço anterior. O envio agora confere endereço, carrinho e pagamento antes de abrir o WhatsApp. Uma validação encerrada em um diálogo antigo também deixa de avançar para outro pedido. |
| Alta | Publicação | O build copiava apenas arquivos conhecidos, mas deixava sobras em `dist`, que podiam entrar na publicação. O build agora rejeita arquivos, diretórios e links fora da lista esperada. Regras dos arquivos estáticos também impedem que a interface seja exibida dentro de um iframe de terceiros. |
| Alta | Caixa e banco | Pré-vendas aceitavam listas com itens malformados. O fluxo legado de movimentação também podia gravar venda a receber sem identificador de venda, que ficava inacessível para baixa. A migração 015 aplica validação nas novas gravações e preserva as linhas antigas para conciliação. |
| Alta | Dependências de desenvolvimento | O npm reportou quatro avisos envolvendo Wrangler, Miniflare, Undici e ws. A atualização dentro da versão principal resolveu os quatro na segunda consulta. A revisão é do grafo de dependências verificado pelo npm. |
| Média | Perfil e recuperação | A verificação da sessão pode renovar o token do perfil, e ocorre antes de gravar alterações. A redefinição de senha agora confirma a gravação mesmo quando o login automático falha e orienta a entrar com a nova senha. |
| Média | Venda e reposição | A sincronização atualiza saldos, clientes e listas sem reconstruir a venda ou apagar a busca. Código numérico incompleto na reposição exige seleção explícita. Se um preço mudar durante a venda, o caixa atualiza o total e pede nova confirmação. |
| Média | Pré-vendas e comprovantes | Remover o último item desvincula a pré-venda retomada. A retomada verifica itens antigos inválidos. Comprovantes de vendas quitadas em mais de uma forma mostram os recebimentos individuais e identificam as formas combinadas. |
| Média | Configuração do catálogo | Publicação, contato e compartilhamento ficam bloqueados até a configuração atual carregar. Uma leitura com falha não oferece ações baseadas no estado anterior. |
| Média | Relatórios e exportação | O CSV inclui referência da venda e distingue operações em aberto. A exportação prefixa textos que a planilha poderia interpretar como fórmulas e escapa aspas. O histórico móvel omite o preço unitário quando a linha representa uma venda agrupada. O painel identifica que o valor vendido inclui valores a receber. A exportação JSON é identificada como exportação de dados. |

## Validação

- Os 68 testes automatizados passaram. O Wrangler concluiu o empacotamento com `--dry-run`. A página pública e o endpoint de configuração do login responderam HTTP 200 no endereço de produção.

- As migrações foram executadas em PostgreSQL embarcado. Os testes cobrem isolamento entre contas, integridade do estoque, idempotência, pré-vendas, pagamentos parciais e fechamento.
- Os testes de interface exercitam código numérico incompleto, sincronização durante edição, troca de sessão, comprovantes e exportação CSV.
- Um arquivo de teste inserido em `dist` foi rejeitado. Após sua remoção, a compilação voltou a concluir normalmente.
- A revisão de dependências foi executada no registro npm antes e depois da atualização.

## Pendências operacionais

| Prioridade | Pendência | Ação necessária |
| --- | --- | --- |
| Alta | Disponibilidade e recuperação | O Supabase já pausou o projeto em ocasiões anteriores. Definir a disponibilidade necessária, confirmar a política de backups e executar uma restauração de teste. A exportação JSON omite configurações, arquivos de imagem e metadados de operação necessários para reconstruir o serviço. |
| Alta | Conciliação do dinheiro em caixa | O saldo esperado soma vendas e recebimentos em dinheiro e considera cancelamentos como devoluções. Compras, sangrias e suprimentos ficam fora do cálculo. Vendas em dinheiro feitas sem turno aberto também ficam fora do fechamento seguinte. É preciso definir a regra da loja antes de exigir abertura ou introduzir lançamentos de gaveta. |
| Média | Concorrência na fronteira do turno | Horários no banco usam o início da transação. Uma operação em fila num fechamento pode cair perto da fronteira do turno. Validar com conexões PostgreSQL concorrentes antes de mudar a atribuição dos lançamentos. |
| Média | Recuperação do carrinho | Uma venda em edição vive na sessão da página até ser suspensa ou enviada. O navegador recebe um pedido de confirmação ao recarregar com uma venda em andamento. Se o recarregamento prosseguir, o carrinho e a referência local de uma confirmação interrompida podem se perder. Conferir Movimentações antes de recriar uma venda após falha. |
| Média | Volume de dados | A sincronização ainda solicita o histórico completo da conta. Medir em uma base representativa e, se necessário, separar dados do caixa, paginar relatórios e adicionar atualização incremental. |
| Média | Validação no balcão | Testar uma venda autenticada de ponta a ponta, leitor e impressora física em 58 mm e 80 mm. Confirmar também a entrega de e-mails de recuperação. Esses testes não foram realizados nesta auditoria. |

## Publicação

A migração `015_counter_integrity.sql` deve ser aplicada após a 014. Depois, publique o Worker e confira a leitura do estoque, o checkout e a autenticação no ambiente de destino. Esta revisão não executa operações em contas de clientes nem modifica o banco de produção.
