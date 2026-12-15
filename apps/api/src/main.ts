import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import { json } from 'express';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  const config = app.get(ConfigService);
  const webUrl = config.get<string>('app.webUrl')!;
  const port = config.get<number>('app.port')!;

  app.use(helmet());

  // O relatório de avaliações envia mais dados que o limite padrão (100kb).
  app.use('/api/v1/reports', json({ limit: '2mb' }));

  // Origens permitidas: o front do Forms + o Board View de relatórios.
  // REPORTS_ALLOWED_ORIGINS: lista separada por vírgula (ex.: https://relatorio-avaliacoes.netlify.app)
  const extraOrigins = (process.env.REPORTS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.enableCors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (origin === webUrl || extraOrigins.includes(origin)) return callback(null, true);
      // Apps hospedados no próprio monday (Developer Center > Build > upload)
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
