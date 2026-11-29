import 'dotenv/config';
import { DataSource } from 'typeorm';
import { JobSearchCriteriaEntity } from './job-search-criteria/entities/job-search-criteria.entity';
import { JobSearchEntity } from './job-search/entities/job-search.entity';
import { SuggestedActionEntity } from './suggested-actions/entities/suggested-action.entity';
import { GmailMessageOutcomeEntity } from './gmail/entities/gmail-message-outcome.entity';
import { GmailPassEntity } from './gmail/entities/gmail-pass.entity';
import { SenderRegistryEntity } from './gmail/entities/sender-registry.entity';
import { UserEntity } from './users/entities/user.entity';

export const AppDataSource = new DataSource({
  type: 'postgres',
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  username: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  entities: [UserEntity, JobSearchEntity, JobSearchCriteriaEntity, SuggestedActionEntity, GmailPassEntity, GmailMessageOutcomeEntity, SenderRegistryEntity],
  migrations: ['src/migrations/!(*.spec).ts'],
  synchronize: false,
});
