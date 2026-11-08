import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt.guard';
import { HelperService } from '../services/helper.service';
import { AcceptSuggestedActionDto, SuggestedActionResponseDto } from './dto/suggested-action.dto';
import { SuggestedActionResolution } from './enums/suggested-action.enum';
import { SuggestedActionsExecutor } from './services/suggested-actions-executor.service';
import { SuggestedActionsReconciler } from './services/suggested-actions-reconciler.service';
import { SuggestedActionsService } from './services/suggested-actions.service';

interface AuthedRequest extends Request {
  user: { userId: number; email: string };
}

@Controller('pending-actions')
@UseGuards(JwtAuthGuard)
export class SuggestedActionsController {
  constructor(
    private readonly suggestedActions: SuggestedActionsService,
    private readonly executor: SuggestedActionsExecutor,
    private readonly reconciler: SuggestedActionsReconciler,
    private helperService: HelperService
  ) { }

  @Get()
  async list(@Req() req: AuthedRequest): Promise<SuggestedActionResponseDto[]> {
    const pending = await this.suggestedActions.listPendingForUser(req.user.userId);
    const items = await this.reconciler.dropSatisfied(req.user.userId, pending);
    return items.map(this.helperService.toResponse);
  }

  @Post(':id/accept')
  async accept(
    @Req() req: AuthedRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: AcceptSuggestedActionDto,
  ): Promise<SuggestedActionResponseDto> {
    const action = await this.suggestedActions.getOwned(req.user.userId, id);
    await this.executor.execute(action, body ?? {});
    const resolved = await this.suggestedActions.markResolved(action.id, SuggestedActionResolution.ACCEPTED);
    return this.helperService.toResponse(resolved);
  }

  @Post(':id/reject')
  async reject(
    @Req() req: AuthedRequest,
    @Param('id', ParseIntPipe) id: number,
  ): Promise<SuggestedActionResponseDto> {
    const action = await this.suggestedActions.getOwned(req.user.userId, id);
    const resolved = await this.suggestedActions.markResolved(action.id, SuggestedActionResolution.REJECTED);
    return this.helperService.toResponse(resolved);
  }
}