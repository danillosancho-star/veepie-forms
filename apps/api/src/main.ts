import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import { json, urlencoded } from 'express';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  const config = app.get(ConfigService);
  const webUrl = config.get<string>('app.webUrl')!;
  const port = config.get<number>('app.port')!;

  app.use(helmet());

  // Leitura do corpo das requisições (JSON e formulário) para TODAS as rotas.
  // Atenção: não restringir a um caminho. Se o parser JSON for registrado só
  // em /api/v1/reports, o Nest deixa de registrar o dele e as demais rotas
  // (webhook do monday, formulários) passam a receber body undefined.
  // Limite de 2mb por causa do relatório de avaliações.
  app.use(json({ limit: '2mb' }));
  app.use(urlencoded({ extended: true, limit: '2mb' }));

  // Origens permitidas: o front do Forms + o Board View de relatórios.
  const extraOrigins = (process.env.REPORTS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.enableCors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (origin === webUrl || extraOrigins.includes(origin)) return callback(null, true);
      if (/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.monday\.app$/i.test(origin)) return callback(null, true);
      return callback(null, false);
    },
    methods: ['GET', 'POST'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.setGlobalPrefix('api/v1');

  await app.listen(port);
  console.log(`Veepie Forms API rodando em http://localhost:${port}/api/v1`);
}

bootstrap();
