import {parentPort, workerData} from 'node:worker_threads';
import type {PredictionJob} from '../../../contracts/index.ts';
import {compare, predict} from '../prediction/experiment.ts';

const port = parentPort;
if (!port) throw Error('Worker で実行してください。');
const {stage, data, rounds, ranking}: PredictionJob = workerData;
if (stage === 'cap.fit') port.postMessage(compare(data, rounds, trial => port.postMessage({trial})));
else if (stage === 'cap.predict') port.postMessage(predict(data, rounds, ranking));
else throw Error('未登録の処理です。');
