import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { SenderClass, SenderSource, SenderStatus } from '../interfaces/sender-registry.interface';

/**
 * A sender domain and what kind of sender it is. Standalone on purpose: no
 * relations in either direction (not to a user, not to an outcome), so one
 * resolution serves every user and the table can be edited by hand. Other
 * tables store the class as a plain value, never a reference. The unique index
 * on `domain` lives in the migration.
 */

/** declared here and created by the migration */
@Index('uq_sender_registry_domain', ['domain'], { unique: true })
@Entity({ name: 'sender_registry', schema: 'public' })
export class SenderRegistryEntity {
  @PrimaryGeneratedColumn({ name: 'id' })
  id: number;

  /** Lower case, no trailing dot. */
  @Column({ name: 'domain', type: 'varchar', length: 255 })
  domain: string;

  @Column({ name: 'class', type: 'varchar', length: 32 })
  class: SenderClass;

  @Column({ name: 'source', type: 'varchar', length: 16 })
  source: SenderSource;

  @Column({ name: 'status', type: 'varchar', length: 16, default: 'verified' })
  status: SenderStatus;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt: Date;
}
