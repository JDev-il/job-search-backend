import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { firstValueFrom } from 'rxjs';
import { UserService } from '../../users/users.service';
import { GMAIL_URLS } from '../constants/urls';
import { GmailReconnectRequiredException } from '../exceptions/gmail-reconnect-required.exception';
import { GmailWatchResponse } from '../interfaces/gmail.interface';
import { GmailAuthService } from './gmail-auth.service';
@Injectable()
export class GmailWatchService {
  private readonly logger = new Logger(GmailWatchService.name);
  private readonly pubSubTopic: string;

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    private readonly gmailAuthService: GmailAuthService,
    private readonly userService: UserService,
  ) {
    this.pubSubTopic = this.configService.get<string>('GMAIL_PUBSUB_TOPIC');
  }

  /** Never throws; false means no watch is registered. */
  async registerWatch(userId: number, gmailEmail: string): Promise<boolean> {
    try {
      const token = await this.gmailAuthService.getValidToken(userId);
      const response = await firstValueFrom(
        this.httpService.post<GmailWatchResponse>(
          GMAIL_URLS.WATCH,
          // Watch the entire mailbox (not just INBOX) so we still see emails
          // that user-defined filters route to other labels on arrival.
          // Classification filters out non-job content downstream.
          { topicName: this.pubSubTopic },
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );
      const { historyId } = response.data;
      await this.userService.saveGmailWatchData(userId, historyId, gmailEmail);
      this.logger.log(`Watch registered for user ${userId} (${gmailEmail}), historyId=${historyId}`);
      return true;
    }
    catch (err) {
      if (err instanceof GmailReconnectRequiredException) {
        this.logger.warn(`Not registering a Gmail watch for user ${userId}: Gmail needs to be reconnected`);
        return false;
      }
      // message/status/body only — the axios error's `config` carries the Bearer header.
      const e = err as { message?: string; response?: { status?: number; data?: unknown } };
      this.logger.error(
        `Error registering to Gmail account for user: {id: ${userId}, email: ${gmailEmail}}: ${e?.message ?? err}` +
        (e?.response?.status ? ` [HTTP ${e.response.status}]` : '') +
        (e?.response?.data ? ` body=${JSON.stringify(e.response.data)}` : ''),
      );
      return false;
    }
  }

  async renewWatch(userId: number): Promise<void> {
    const user = await this.userService.findOneById(userId);
    if (!user.gmailEmail) return;
    if (await this.registerWatch(userId, user.gmailEmail)) {
      this.logger.log(`Watch renewed for user ${userId}`);
    }
  }

  /** Daily, as Google recommends: a watch expires after 7 days, and a failed one gets another try. */
  @Cron('0 0 * * *')
  async renewAllWatches(): Promise<void> {
    const users = await this.userService.findUsersWithGmail();
    this.logger.log(`Renewing Gmail watches for ${users.length} user(s)`);
    await Promise.all(users.map((u) => this.renewWatch(u.userId)));
  }
}
