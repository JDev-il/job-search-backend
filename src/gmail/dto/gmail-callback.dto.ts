import { IsOptional, IsString } from 'class-validator';

export class GmailCallbackDto {
  /** Absent when the user cancels on Google's screen. */
  @IsOptional()
  @IsString()
  code?: string;

  @IsOptional()
  @IsString()
  error?: string;

  @IsString()
  state: string;
}
