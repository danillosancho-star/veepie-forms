import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Relatório de avaliações de competência gerado pelo Claude.
 *
 * Variáveis de ambiente (Railway, serviço api):
 *   ANTHROPIC_API_KEY            obrigatória
 *   REPORTS_MONDAY_CLIENT_SECRET obrigatória — Client Secret do app no monday Developer Center
 *   ANTHROPIC_MODEL              opcional (padrão: claude-sonnet-5-5)
 *   REPORTS_ALLOWED_ACCOUNT_IDS  opcional — ids de conta monday permitidos, separados por vírgula
 */

const DEFAULT_MODEL = 'claude-sonnet-5-5';
// max_tokens cobre pensamento + texto. Com o pensamento prévio desligado (ver thinkingConfig),
// tudo vai para o relatório.
const MAX_TOKENS = 32000;

/**
 * Nos modelos 5.5 o pensamento vem ligado por padrão e consome o max_tokens antes do texto.
 * Para um relatório (sem ferramentas), desligamos o pensamento prévio com "between_tools"
 * — nesses modelos "disabled" retorna erro 400. Em outros modelos, não enviamos nada.
 */
function thinkingConfig(model: string) {
  if (/-5-5/.test(model)) {
    return { thinking: { type: 'between_tools' }, output_config: { effort: 'medium' } };
  }
  return {};
}
const MAX_REPORTS_PER_HOUR = 20;

export interface MondaySession {
  userId: string;
  accountId: string;
}

const SYSTEM_PROMPT = `Você é um analista sênior de Gestão de Pessoas, especializado em avaliação de competências em laboratórios de análises clínicas com sistema de gestão da qualidade.

Você recebe, em JSON, as avaliações de competência de um período já filtrado e os indicadores já calculados. Escreva um relatório em português do Brasil, em Markdown, com exatamente esta estrutura:

# Relatório de Avaliação de Competências
Uma linha com: quadro, período (datas no formato DD/MM/AAAA) e data de emissão.

## Parte I — Relatório Sintético
### 1. Visão geral
Um parágrafo curto e uma tabela com os indicadores do campo "resumo" (avaliações no período, preenchidas, analisadas pelo RH, pendentes de análise, não preenchidas, média geral, % de notas "Atende" ou acima, colaboradores com média abaixo de 3).
### 2. Desempenho por competência
Tabela com competência, média, nº de notas e % abaixo do esperado (notas 1 e 2), da maior para a menor média. Depois, comente as 3 competências mais fortes e as 3 mais frágeis.
### 3. Desempenho por cargo
Tabela com cargo, nº de avaliações e média, e um comentário curto.
### 4. Evolução no período
Só se houver mais de um mês em "por_mes"; caso contrário, escreva que o período tem um único mês.
### 5. Pontos de atenção
Lista objetiva: colaboradores com média abaixo de 3, competências críticas, avaliações pendentes de análise do RH ou não preenchidas.
### 6. Recomendações e plano de ação
Tabela com ação, público-alvo, prioridade (Alta/Média/Baixa) e prazo sugerido. Baseie-se nas competências frágeis e nas necessidades de treinamento levantadas pelos avaliadores.

## Parte II — Relatório Analítico
Uma subseção por avaliação preenchida, em ordem alfabética de colaborador:
### Nome do colaborador — Cargo
- Data, avaliador, situação no RH e média (1 casa decimal).
- Destaques: competências com nota 4 ou 5 (ou "nenhum").
- Abaixo do esperado: competências com nota 1 ou 2 (ou "nenhuma").
- Observações do avaliador: síntese em até 2 frases dos campos de pontos de melhoria e necessidades de treinamento (ou "sem observações").
- Recomendação: 1 a 2 frases, prática e específica.

Regras:
- Use somente os dados fornecidos. Não invente nomes, números, cargos nem fatos.
- Use os indicadores já calculados ("resumo", "por_competencia", "por_cargo", "por_mes"); não recalcule.
- Escala: 1 Não Atende, 2 Atende Parcialmente, 3 Atende, 4 Acima do Esperado, 5 Muito Acima do Esperado. "Não Aplicável" (null) fica fora de qualquer cálculo.
- Em "notas", cada posição corresponde à competência de mesma posição em "competencias"; null significa não aplicável ou não preenchido.
- Números com 1 casa decimal e vírgula decimal.
- Se houver menos de 5 avaliações preenchidas, avise que a amostra é pequena e as conclusões são indicativas.
- Com mais de 30 avaliações preenchidas, mantenha cada entrada da Parte II em no máximo 5 linhas.
- Tom profissional, respeitoso e construtivo; avalie desempenho, nunca a pessoa.
- Não escreva nada antes do título nem depois da Parte II.`;

@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);
  private readonly usage = new Map<string, number[]>();
  private readonly running = new Set<string>();

  /** Valida o sessionToken (JWT HS256) que o monday entrega ao Board View. */
  verifySession(authHeader?: string): MondaySession {
    const secret = process.env.REPORTS_MONDAY_CLIENT_SECRET;
    if (!secret) throw new UnauthorizedException('Relatórios não configurados no servidor.');

    const token = (authHeader ?? '').replace(/^Bearer\s+/i, '').trim();
    const parts = token.split('.');
    if (parts.length !== 3) throw new UnauthorizedException('Sessão inválida.');

    const [h, p, s] = parts;
    const expected = createHmac('sha256', secret).update(`${h}.${p}`).digest();
    const given = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new UnauthorizedException('Sessão inválida.');
    }

    let payload: any;
    try {
      payload = JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    } catch {
      throw new UnauthorizedException('Sessão inválida.');
    }
    if (payload.exp && payload.exp * 1000 < Date.now()) {
      throw new UnauthorizedException('Sessão expirada. Recarregue o quadro.');
    }

    const dat = payload.dat ?? {};
    const session: MondaySession = {
      userId: String(dat.user_id ?? ''),
      accountId: String(dat.account_id ?? ''),
    };

    const allowed = (process.env.REPORTS_ALLOWED_ACCOUNT_IDS ?? '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
    if (allowed.length && !allowed.includes(session.accountId)) {
      throw new UnauthorizedException('Conta não autorizada.');
    }
    return session;
  }

  /** Limite simples: 1 geração por vez por usuário e no máximo N por hora. */
  acquire(session: MondaySession): string | null {
    const key = `${session.accountId}:${session.userId}`;
    if (this.running.has(key)) return 'Já existe um relatório sendo gerado para você. Aguarde terminar.';
    const now = Date.now();
    const recent = (this.usage.get(key) ?? []).filter((t) => now - t < 3600_000);
    if (recent.length >= MAX_REPORTS_PER_HOUR) {
      return 'Limite de relatórios por hora atingido. Tente novamente mais tarde.';
    }
    recent.push(now);
    this.usage.set(key, recent);
    this.running.add(key);
    return null;
  }

  release(session: MondaySession) {
    this.running.delete(`${session.accountId}:${session.userId}`);
  }

  /** Chama o Claude em streaming e repassa cada trecho de texto via onText. */
  async streamReport(data: unknown, onText: (chunk: string) => void): Promise<void> {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY não configurada no servidor.');

    const model = process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: MAX_TOKENS,
        stream: true,
        ...thinkingConfig(model),
        system: SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content:
              'Dados das avaliações (JSON):\n\n```json\n' +
              JSON.stringify(data) +
              '\n```\n\nGere o relatório.',
          },
        ],
      }),
    });

    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      this.logger.error(`Anthropic ${res.status}: ${text.slice(0, 500)}`);
      throw new Error(`Falha ao chamar o Claude (HTTP ${res.status}).`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const event = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        for (const line of event.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const json = line.slice(5).trim();
          if (!json) continue;
          let msg: any;
          try {
            msg = JSON.parse(json);
          } catch {
            continue;
          }
          if (msg.type === 'content_block_delta' && msg.delta?.type === 'text_delta') {
            onText(msg.delta.text);
          } else if (msg.type === 'error') {
            throw new Error(msg.error?.message ?? 'Erro do Claude durante a geração.');
          } else if (msg.type === 'message_delta' && msg.delta?.stop_reason === 'max_tokens') {
            onText('\n\n> Relatório interrompido por tamanho. Reduza o período ou filtre por cargo.\n');
          }
        }
      }
    }
  }
}
