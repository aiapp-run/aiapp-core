import { ContractError } from './errors.js';
import type { ExecutionTarget, RenderMode, ServiceSideEffect } from './types.js';
import {
  expectAllowedEgressList,
  expectBoolean,
  expectExecutionTarget,
  expectKnownFields,
  expectNonEmptyString,
  expectObject,
  expectPattern,
  expectPositiveSafeInt,
  expectRenderMode,
  expectRequiredServicesList,
  expectServiceSideEffect,
  expectUniqueStringList,
  fmt,
} from './validate.js';

const APP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SERVICE_ALIAS_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const OPERATION_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export interface AppPackageLargeObjectsContract {
  transport: 'stream' | 'blob-handle';
  endpoints: string[];
}

export interface AppPackageServiceOperationContract {
  sideEffect: ServiceSideEffect;
}

export interface AppPackageServiceContract {
  providerAppId: string;
  exportName: string;
  interfaceVersion: number;
  sideEffect: ServiceSideEffect;
  operations?: Record<string, AppPackageServiceOperationContract>;
  largeObjects?: AppPackageLargeObjectsContract;
}

export interface AppPackageAiappManifest {
  schemaVersion: 1;
  id: string;
  render: RenderMode;
  executionTarget: ExecutionTarget;
  allowedEgress?: string[];
  requiredServices?: string[];
  devProfile?: boolean;
  services?: Record<string, AppPackageServiceContract>;
}

function parseLargeObjectsContract(raw: unknown, where: string): AppPackageLargeObjectsContract {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, ['transport', 'endpoints']);
  const transportRaw = obj['transport'];
  if (transportRaw !== 'stream' && transportRaw !== 'blob-handle') {
    throw new ContractError(`${where}.transport: expected "stream" | "blob-handle", got ${fmt(transportRaw)}`);
  }
  const endpoints = expectUniqueStringList(obj['endpoints'], `${where}.endpoints`);
  for (let i = 0; i < endpoints.length; i += 1) {
    const endpoint = endpoints[i]!;
    if (!endpoint.startsWith('/')) {
      throw new ContractError(`${where}.endpoints[${i}]: endpoint must start with "/" (got ${fmt(endpoint)})`);
    }
  }
  return { transport: transportRaw, endpoints };
}

function parseServiceOperations(
  raw: unknown,
  where: string,
): Record<string, AppPackageServiceOperationContract> {
  const obj = expectObject(raw, where);
  const out: Record<string, AppPackageServiceOperationContract> = {};
  for (const [opName, opRaw] of Object.entries(obj)) {
    if (!OPERATION_NAME_PATTERN.test(opName)) {
      throw new ContractError(`${where}[${JSON.stringify(opName)}]: invalid operation name`);
    }
    const opWhere = `${where}.${opName}`;
    const opObj = expectObject(opRaw, opWhere);
    expectKnownFields(opObj, opWhere, ['sideEffect']);
    out[opName] = {
      sideEffect: expectServiceSideEffect(opObj['sideEffect'], `${opWhere}.sideEffect`),
    };
  }
  return out;
}

function parseServiceContract(raw: unknown, where: string): AppPackageServiceContract {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, [
    'providerAppId',
    'exportName',
    'interfaceVersion',
    'sideEffect',
    'operations',
    'largeObjects',
  ]);
  const out: AppPackageServiceContract = {
    providerAppId: expectPattern(
      obj['providerAppId'],
      `${where}.providerAppId`,
      APP_ID_PATTERN,
      'lowercase alphanumeric/hyphen app id',
    ),
    exportName: expectNonEmptyString(obj['exportName'], `${where}.exportName`),
    interfaceVersion: expectPositiveSafeInt(obj['interfaceVersion'], `${where}.interfaceVersion`),
    sideEffect: expectServiceSideEffect(obj['sideEffect'], `${where}.sideEffect`),
  };
  if (obj['operations'] !== undefined) {
    out.operations = parseServiceOperations(obj['operations'], `${where}.operations`);
  }
  if (obj['largeObjects'] !== undefined) {
    out.largeObjects = parseLargeObjectsContract(obj['largeObjects'], `${where}.largeObjects`);
  }
  return out;
}

/** Parses and validates an app-level `package.json#aiapp` manifest (Constitution §3.1). */
export function parseAppPackageAiappManifest(
  raw: unknown,
  where = 'package.json.aiapp',
): AppPackageAiappManifest {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, [
    'schemaVersion',
    'id',
    'render',
    'executionTarget',
    'allowedEgress',
    'requiredServices',
    'devProfile',
    'services',
  ]);
  const schemaVersion = expectPositiveSafeInt(obj['schemaVersion'], `${where}.schemaVersion`);
  if (schemaVersion !== 1) {
    throw new ContractError(`${where}.schemaVersion: expected 1, got ${fmt(schemaVersion)}`);
  }

  const out: AppPackageAiappManifest = {
    schemaVersion: 1,
    id: expectPattern(obj['id'], `${where}.id`, APP_ID_PATTERN, 'lowercase alphanumeric/hyphen app id'),
    render: expectRenderMode(obj['render'], `${where}.render`),
    executionTarget: expectExecutionTarget(obj['executionTarget'], `${where}.executionTarget`),
  };

  if (obj['allowedEgress'] !== undefined) {
    out.allowedEgress = expectAllowedEgressList(obj['allowedEgress'], `${where}.allowedEgress`);
  }
  if (obj['requiredServices'] !== undefined) {
    out.requiredServices = expectRequiredServicesList(obj['requiredServices'], `${where}.requiredServices`);
  }
  if (obj['devProfile'] !== undefined) {
    out.devProfile = expectBoolean(obj['devProfile'], `${where}.devProfile`);
  }
  if (obj['services'] !== undefined) {
    const servicesObj = expectObject(obj['services'], `${where}.services`);
    const services: Record<string, AppPackageServiceContract> = {};
    for (const [alias, svcRaw] of Object.entries(servicesObj)) {
      if (!SERVICE_ALIAS_PATTERN.test(alias)) {
        throw new ContractError(`${where}.services[${JSON.stringify(alias)}]: invalid service alias`);
      }
      services[alias] = parseServiceContract(svcRaw, `${where}.services.${alias}`);
    }
    out.services = services;
  }

  return out;
}
