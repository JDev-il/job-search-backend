import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EmailModule } from '../emails/email-intelligence.module';
import { JobSearchModule } from '../job-search/job-search.module';
import { SuggestedActionsModule } from '../suggested-actions/suggested-actions.module';
import { UsersModule } from '../users/users.module';
import { GmailMessageOutcomeEntity } from './entities/gmail-message-outcome.entity';
import { GmailPassEntity } from './entities/gmail-pass.entity';
import { SenderRegistryEntity } from './entities/sender-registry.entity';
import { GmailHelperService } from './services/gmail-helper.service';
import { GmailAuthController } from './controllers/gmail-auth.controller';
import { GmailWebhookController } from './controllers/gmail-webhook.controller';
import { GmailApiService } from './services/gmail-api.service';
import { GmailAuthService } from './services/gmail-auth.service';
import { GmailCatchUpService } from './services/gmail-catch-up.service';
import { GmailOutcomesService } from './services/gmail-outcomes.service';
import { GmailProcessingService } from './services/gmail-processing.service';
import { SenderRegistryService } from './services/sender-registry.service';
import { GmailWatchService } from './services/gmail-watch.service';

@Module({
  imports: [
    HttpModule,
    ConfigModule,
    TypeOrmModule.forFeature([GmailPassEntity, GmailMessageOutcomeEntity, SenderRegistryEntity]),
    // Needed so GmailAuthService can sign/verify the OAuth `state` param
    // as a short-lived JWT instead of trusting a raw userId (see below).
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        secret: configService.get<string>('JWT_SECRET_KEY'),
      }),
    }),
    UsersModule,
    EmailModule,
    JobSearchModule,
    SuggestedActionsModule,
  ],
  controllers: [GmailAuthController, GmailWebhookController],
  providers: [GmailAuthService, GmailApiService, GmailWatchService, GmailProcessingService, GmailOutcomesService, GmailCatchUpService, GmailHelperService, SenderRegistryService],
  exports: [GmailAuthService, GmailApiService, GmailWatchService, GmailProcessingService],
})
export class GmailModule {}
