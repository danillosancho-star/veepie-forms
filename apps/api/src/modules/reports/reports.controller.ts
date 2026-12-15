import { Body, Controller, Headers, HttpStatus, Logger, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ReportsService } from './reports.service';

const MAX_PAYLOAD_CHARS = 300_000;

@Controller('reports')
export class ReportsController {
  private readonly logger = new Logger(ReportsController.name);

  constructor(private reports: ReportsService) {}

  /**
   * POST /api/v1/reports/evaluations
   * Header: Authorization: Bearer <sessionToken do monday>
   * Body:   indicadores agregados (montados pelo Board View) — só para a análise e propostas
   * Resposta: texto Markdown em streaming (text/plain).
   */
  @Post('evaluations')
  async evaluations(
    @Headers('authorization') auth: string,
    @Body() body: any,
    @Res() res: Response,
  ) {
    let session;
    try {
      session = this.reports.verifySession(auth);
    } catch (err: any) {
      return res.status(HttpStatus.UNAUTHORIZED).json({ message: err?.message ?? 'Não autorizado.' });
    }

    if (!body || typeof body !== 'object' || !body.resumo) {
      return res.status(HttpStatus.BAD_REQUEST).json({ message: 'Dados do relatório ausentes.' });
    }
    if (JSON.stringify(body).length > MAX_PAYLOAD_CHARS) {
      return res
        .status(HttpStatus.PAYLOAD_TOO_LARGE)
        .json({ message: 'Dados demais para a análise. Reduza o período ou filtre por cargo.' });
    }

    const busy = this.reports.acquire(session);
    if (busy) return res.status(HttpStatus.TOO_MANY_REQUESTS).json({ message: busy });

    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    // Se a tela desistir (filtro trocado, aba fechada), cancela a chamada ao Claude:
    // não gasta tokens à toa e libera o usuário para o próximo pedido.
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });

    const started = Date.now();
    try {
      await this.reports.streamReport(
        body,
        (chunk) => {
          if (!abort.signal.aborted) res.write(chunk);
        },
        abort.signal,
      );
      this.logger.log(
        `Relatório gerado (conta ${session.accountId}, usuário ${session.userId}, ` +
          `${body.resumo?.preenchidas ?? '?'} avaliações, ${Math.round((Date.now() - started) / 1000)}s)`,
      );
    } catch (err: any) {
      if (abort.signal.aborted) {
        this.logger.log(`Análise cancelada pela tela (conta ${session.accountId}, usuário ${session.userId})`);
      } else {
        this.logger.error('Erro ao gerar relatório', err);
        res.write(`\n\n[ERRO] ${err?.message ?? 'Falha ao gerar o relatório.'}\n`);
      }
    } finally {
      this.reports.release(session);
      if (!res.writableEnded) res.end();
    }
  }
}
