import { randomUUID } from 'node:crypto';

import {
  CodeBuildClient,
  StartBuildCommand,
  BatchGetBuildsCommand
} from '@aws-sdk/client-codebuild';

import {
  S3Client,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectsCommand
} from '@aws-sdk/client-s3';

import {
  SSMClient,
  GetParameterCommand
} from '@aws-sdk/client-ssm';

import pg from 'pg';

const { Pool } = pg;
const region = process.env.AWS_REGION || 'eu-north-1';
const s3 = new S3Client({ region });
const codebuild = new CodeBuildClient({ region });
const ssm = new SSMClient({ region });
const allowedOrigin = process.env.ALLOWED_ORIGIN || 'https://backup.viopoint.co.ke';
const prefix = (process.env.BACKUP_PREFIX || 'viopoint').replace(/^\/+|\/+$/g, '');
let cachedDbUrl;
let pool;
