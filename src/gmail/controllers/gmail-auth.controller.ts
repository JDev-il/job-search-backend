import { Body, Controller, Delete, Get, HttpCode, HttpException, HttpStatus, InternalServerErrorException, Logger, Post, Query, Redirect, Req, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { JwtAuthGuard } from '../../auth/guards/jwt.guard';
import { GmailCallbackDto } from '../dto/gmail-callback.dto';
import { GmailConnectResult, GmailStatusResponse } from '../interfaces/gmail.interface';
import { GmailAuthService } from '../services/gmail-auth.service';
import { GmailProcessingService } from '../services/gmail-processing.service';
import { GmailWatchService } from '../services/gmail-watch.service';

@Controller('auth/gmail')
export class GmailAuthController {
  private logger = new Logger(GmailAuthController.name);
  constructor(
    private readonly gmailAuthService: GmailAuthService,
    private readonly gmailWatchService: GmailWatchService,
    private readonly processingService: GmailProcessingService,
    private readonly configService: ConfigService,
  ) { }

  /**
   * Step 1: frontend calls this (with Bearer token) to get the OAuth URL,
   * then opens it in a popup window.
   */
  @UseGuards(JwtAuthGuard)
  @Get('url')
  getAuthUrl(@Req() req: Request): { url: string } {
    const { userId, email } = req.user as { userId: number; email: string };
    return { url: this.gmailAuthService.getAuthUrl(userId, email) };
  }

  @UseGuards(JwtAuthGuard)
  @Post('consent')
  recordConsent(@Body('accepted') accepted: boolean): { gmailConsent: boolean } {
    return { gmailConsent: !!accepted };
  }

  /**
   * Step 2: Google redirects the same tab here. Always sends the browser back
   * to the app with the outcome in ?gmail=.
   */
  @Get('callback')
  @Redirect()
  async handleCallback(@Query() dto: GmailCallbackDto): Promise<{ url: string }> {
    const result = await this.connectMailbox(dto);
    return { url: `${this.configService.get<string>('FRONTEND_URL')}/activity?gmail=${result}` };
  }

  private async connectMailbox({ code, state, error }: GmailCallbackDto): Promise<GmailConnectResult> {
    if (error === 'access_denied') return 'declined';
    try {
      const userId = this.gmailAuthService.verifyStateToken(state);
      if (!code) return 'failed';
      const gmailEmail = await this.gmailAuthService.exchangeCodeForTokens(code, userId);
      if (!gmailEmail) return 'mismatch';
      // Connected even if the watch fails (it logs why): catch-up covers the mailbox
      // every 15 minutes and the daily renewal retries the watch.
      await this.gmailWatchService.registerWatch(userId, gmailEmail);
      return 'connected';
    } catch (err) {
      this.logger.error(`Gmail connect failed: ${(err as Error).message}`);
      return 'failed';
    }
  }

  @UseGuards(JwtAuthGuard)
  @Get('status')
  async getStatus(@Req() req: Request): Promise<GmailStatusResponse> {
    const { userId, email } = req.user as { userId: number; email: string };
    try {
      return await this.gmailAuthService.getGmailStatus(userId, email);
    }
    catch (err) {
      this.logger.error(`Gmail status check failed for user ${userId}: ${(err as Error).message}`);
      throw new InternalServerErrorException('Could not read Gmail status');
    }
  }

  /**
   * Opt-in catch-up of the last few days of mail, for after a (re)connect.
   * Starts in the background and answers at once; the results arrive as
   * suggested actions (GET /pending-actions), never as silent edits to the table.
   */
  @UseGuards(JwtAuthGuard)
  @Post('backfill')
  @HttpCode(202)
  async backfill(@Req() req: Request): Promise<{ status: 'started' }> {
    const userId = (req.user as { userId: number }).userId;
    // 409 GMAIL_RECONNECT_REQUIRED here, before anything starts, if Gmail isn't usable.
    await this.gmailAuthService.getValidToken(userId);
    if (!this.processingService.tryStartBackfill(userId)) {
      throw new HttpException('A backfill ran recently — try again in a few minutes', HttpStatus.TOO_MANY_REQUESTS);
    }
    return { status: 'started' };
  }

  @UseGuards(JwtAuthGuard)
  @Delete('disconnect')
  @HttpCode(204)
  async disconnect(@Req() req: Request): Promise<void> {
    const userId = (req.user as { userId: number }).userId;
    await this.gmailAuthService.disconnectGmail(userId);
  }
}
