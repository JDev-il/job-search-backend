import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EmailModule } from '../emails/email-intelligence.module';
import { JobSearchModule } from '../job-search/job-search.module';
import { SuggestedActionEntity } from './entities/suggested-action.entity';
import { SuggestedActionsController } from './suggested-actions.controller';
import { SuggestedActionsExecutor } from './services/suggested-actions-executor.service';
import { SuggestedActionsReconciler } from './services/suggested-actions-reconciler.service';
import { SuggestedActionsService } from './services/suggested-actions.service';

@Module({
  imports: [TypeOrmModule.forFeature([SuggestedActionEntity]), JobSearchModule, EmailModule],
  controllers: [SuggestedActionsController],
  providers: [SuggestedActionsService, SuggestedActionsExecutor, SuggestedActionsReconciler],
  exports: [SuggestedActionsService],
})
export class SuggestedActionsModule { }
