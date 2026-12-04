/** 进程内的运行状态（哪些项目、订阅源正在采集），供界面显示「采集中」并防止重复触发。 */
export const runningProjects = new Set<number>();
export const runningFeeds = new Set<string>();

let schedulerOn = false;
export function setSchedulerOn(v: boolean): void {
  schedulerOn = v;
}
export function isSchedulerOn(): boolean {
  return schedulerOn;
}
