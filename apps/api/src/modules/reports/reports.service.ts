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
const MAX_TOKENS = 6000;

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

O relatório sintético (indicadores e tabelas) e o analítico (ficha de cada colaborador) já foram montados pelo sistema. Sua tarefa é escrever SOMENTE a seção final "Análise e Propostas", a partir dos dados agregados em JSON.

Escreva em português do Brasil, em Markdown, começando direto no primeiro subtítulo (sem título principal e sem introdução), com exatamente estas seções:

### 1. Diagnóstico geral
Um a dois parágrafos interpretando os resultados. Não repita as tabelas; diga o que os números significam.
### 2. Forças da equipe
De 3 a 5 tópicos.
### 3. Lacunas e riscos
De 3 a 5 tópicos. Quando pertinente, relacione com qualidade e segurança do laboratório (biossegurança, procedimentos, atendimento).
### 4. Propostas e plano de ação
Tabela com: Ação | Público-alvo | Prioridade (Alta/Média/Baixa) | Prazo sugerido | Indicador de acompanhamento. De 4 a 8 linhas.
### 5. Treinamentos recomendados
Agrupe as necessidades levantadas pelos avaliadores ("necessidades_treinamento") em temas, indicando o público. Se não houver, diga que não foram levantadas.
### 6. Acompanhamento individual
Uma linha por pessoa de "abaixo_do_esperado", com a ação sugerida. Se a lista estiver vazia, escreva "Nenhum colaborador com média abaixo de 3 no período."

Regras:
- Use somente os dados fornecidos. Não invente nomes, números, cargos nem fatos, e não recalcule os indicadores.
- Escala: 1 Não Atende, 2 Atende Parcialmente, 3 Atende, 4 Acima do Esperado, 5 Muito Acima do Esperado.
- Números com 1 casa decimal e vírgula decimal.
- Se houver menos de 5 avaliações preenchidas, avise no diagnóstico que a amostra é pequena e as conclusões são indicativas.
- Seja objetivo: no máximo cerca de 900 palavras no total.
- Tom profissional, respeitoso e construtivo; avalie desempenho, nunca a pessoa.
- Não escreva nada depois da seção 6.`;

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
  async streamReport(data: unknown, onText: (chunk: string) => void, signal?: AbortSignal): Promise<void> {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY não configurada no servidor.');

    const model = process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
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
              '\n```\n\nEscreva a seção Análise e Propostas.',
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
            onText('\n\n> Análise interrompida por tamanho. Gere novamente ou reduza o período.\n');
          }
        }
      }
    }
  }
}
