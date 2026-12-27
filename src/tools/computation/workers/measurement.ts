import {parentPort, workerData} from 'node:worker_threads';
import type {MeasurementJob} from '../../../contracts/index.ts';
import {tables} from '../measurements.ts';

if (!parentPort) throw Error('Worker で実行してください。');
const {stage, data}: MeasurementJob = workerData;
if (Object.hasOwn(tables, stage)) parentPort.postMessage(tables[stage](data));
else throw Error('未登録の処理です。');
