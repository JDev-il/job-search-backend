import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import { IsNull, Repository, Not } from 'typeorm';
import { CreateUserDto } from '../auth/dto/user/create-user.dto';
import { NewUserDto } from '../auth/dto/user/login-user.dto';
import { UserEntity } from './entities/user.entity';

export interface GoogleUserData {
  googleId: string;
  email: string;
  firstName: string;
  lastName: string;
}

const DISCONNECTED_GMAIL = {
  gmailAccessToken: null,
  gmailRefreshToken: null,
  gmailTokenExpiry: null,
  gmailHistoryId: null,
  gmailEmail: null,
};

const DEAD_GRANT = {
  gmailAccessToken: null,
  gmailRefreshToken: null,
  gmailTokenExpiry: null,
  gmailHistoryId: null,
};

@Injectable()
export class UserService {

  private emailPattern: RegExp = new RegExp(/^[\w-\.]+@([\w-]+\.)+[\w-]{2,4}$/);

  constructor(
    @InjectRepository(UserEntity) // Inject User repository for database operations
    private readonly userRepository: Repository<UserEntity>,
  ) { }

  async findUsers(): Promise<UserEntity[]> {
    const users = await this.userRepository.find();
    if (!users) {
      throw new NotFoundException(`Users were not found`);
    }
    return users;
  }

  async findOneByEmail(email: string): Promise<UserEntity> {
    if (!this.emailPattern.test(email)) {
      throw NotFoundException.createBody(null, 'Invalid email address', 501);
    }
    return await this.userRepository.findOne({
      where: { email }
    });
  }

  async findOneById(userId: number): Promise<UserEntity> {
    const user = await this.userRepository.findOne({
      where: { userId },
      relations: ['jobSearchData']
    });
    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }
    return user;
  }

  async findByGmailEmail(gmailEmail: string): Promise<UserEntity | null> {
    // A revoked grant keeps its address for the status, but must never receive mail.
    return this.userRepository.findOne({ where: { gmailEmail, gmailRefreshToken: Not(IsNull()) } });
  }

  /**
   * Moves the history cursor forward, never back. Gmail history ids only grow, so a
   * lower one is a stale write (an older pass finishing late, a replayed
   * notification) and would make the next pass read the same range again. The
   * comparison is done by the database, in the same statement as the write, so two
   * passes cannot race each other past it. An empty cursor is always replaced.
   */
  async updateGmailHistoryId(userId: number, historyId: string, gmailEmail: string): Promise<void> {
    if (!/^\d+$/.test(historyId)) {
      throw new Error('Gmail history ids are numeric; refusing to store a malformed cursor');
    }
    await this.userRepository
      .createQueryBuilder()
      .update(UserEntity)
      .set({ gmailHistoryId: historyId })
      .where('user_id = :userId', { userId })
      // Numeric compare, decided in the same statement as the write. A stored
      // value that is not a number is a corrupt cursor: it is replaced rather
      // than compared, since the cast would throw and wedge the cursor for good.
      .andWhere(
        "(gmail_history_id IS NULL OR (CASE WHEN gmail_history_id ~ '^[0-9]+$' THEN CAST(gmail_history_id AS NUMERIC) < CAST(:historyId AS NUMERIC) ELSE TRUE END))",
        { historyId },
      )
      // A pass still running for a mailbox the user has since replaced must not move the new one's cursor.
      .andWhere('gmail_email = :gmailEmail', { gmailEmail })
      .execute();
  }

  async saveGmailWatchData(userId: number, historyId: string, gmailEmail: string): Promise<void> {
    // The address is written with the tokens; a late renewal must not overwrite a newer one.
    await this.seedGmailHistoryId(userId, historyId, gmailEmail);
  }

  /** Only while no cursor is stored, so re-registering can't skip unprocessed mail. */
  private async seedGmailHistoryId(userId: number, historyId: string, gmailEmail: string): Promise<void> {
    await this.userRepository.update(
      { userId, gmailEmail, gmailHistoryId: IsNull() },
      { gmailHistoryId: historyId },
    );
  }

  async findUsersWithGmail(): Promise<UserEntity[]> {
    return this.userRepository
      .createQueryBuilder('user')
      .where('user.gmailRefreshToken IS NOT NULL')
      .select(['user.userId', 'user.gmailHistoryId', 'user.gmailEmail'])
      .getMany();
  }

  async getGmailTokens(userId: number): Promise<Pick<UserEntity, 'gmailAccessToken' | 'gmailRefreshToken' | 'gmailTokenExpiry' | 'gmailEmail'> | null> {
    return this.userRepository.findOne({
      where: { userId },
      select: ['gmailAccessToken', 'gmailRefreshToken', 'gmailTokenExpiry', 'gmailEmail'],
    });
  }

  async updateGmailAccessToken(userId: number, accessToken: string, expiry: Date): Promise<void> {
    await this.userRepository.update(userId, { gmailAccessToken: accessToken, gmailTokenExpiry: expiry });
  }

  /**
   * Stores a new connection. `historyId` is where the mailbox is right now, so
   * the catch-up run can cover it even if registering the watch fails.
   */
  async saveGmailTokens(userId: number, accessToken: string, refreshToken: string, expiry: Date, gmailEmail: string, historyId: string): Promise<void> {
    const previous = (await this.getGmailTokens(userId))?.gmailEmail;
    const replaced = !!previous && previous.toLowerCase() !== gmailEmail.toLowerCase();
    await this.userRepository.update(userId, {
      gmailAccessToken: accessToken,
      gmailRefreshToken: refreshToken,
      gmailTokenExpiry: expiry,
      gmailEmail,
      // A cursor belongs to one mailbox, so it changes in the same write as the mailbox.
      ...(replaced ? { gmailHistoryId: historyId } : {}),
    });
    await this.seedGmailHistoryId(userId, historyId, gmailEmail);
  }

  async clearGmailTokens(userId: number): Promise<void> {
    await this.userRepository.update(userId, DISCONNECTED_GMAIL);
  }

  /**
   * Drops the Gmail tokens only while the stored refresh token is still
   * the one that just failed. If the user reconnected while the failing
   * refresh was in flight, the row holds a newer token and is left alone.
   * Only the gmail_* columns are touched, never the user's own login data. The
   * address stays, so the status reads "expired" rather than "never connected".
   */
  async clearGmailTokensIfRefreshToken(userId: number, refreshToken: string): Promise<boolean> {
    const result = await this.userRepository.update(
      { userId, gmailRefreshToken: refreshToken },
      DEAD_GRANT,
    );
    return (result.affected ?? 0) > 0;
  }

  async findByGoogleId(googleId: string): Promise<UserEntity | null> {
    return this.userRepository.findOne({ where: { googleId } });
  }

  async createGoogleUser(data: GoogleUserData): Promise<UserEntity> {
    const newUser = this.userRepository.create({
      googleId: data.googleId,
      email: data.email,
      firstName: data.firstName,
      lastName: data.lastName,
      password: '',
    });
    return this.userRepository.save(newUser);
  }

  async linkGoogleId(userId: number, googleId: string): Promise<void> {
    await this.userRepository.update(userId, { googleId });
  }

  async createUser(userToAdd: CreateUserDto): Promise<NewUserDto> {
    const existing = await this.userRepository.findOne({ where: { email: userToAdd.email } });
    if (existing) {
      throw new ConflictException('Email already in use');
    }
    const hashedPassword = await bcrypt.hash(userToAdd.password, 10);
    const newUser = this.userRepository.create({
      ...userToAdd,
      password: hashedPassword,
    });
    try {
      return await this.userRepository.save(newUser) as NewUserDto;
    } catch (error) {
      console.error('[createUser] DB error:', error);
      throw Error('User was not saved!')
    }
  }

}