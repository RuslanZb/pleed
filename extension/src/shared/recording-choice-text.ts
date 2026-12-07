import type { Lang } from "./lang";

const en = {
  recorder_choice: "Choose how to record",
  recorder_guest: "Invite a bot",
  recorder_personal: "Record from my tab",
  recorder_notice: "Tell everyone in the call that pleed will record audio for a transcript. Then confirm to start.",
  recorder_confirm: "I’ve told the participants. Start recording",
  recorder_back: "Back",
  recorder_dismiss: "Dismiss",
  recorder_preparing: "Connecting to pleed…",
  recorder_error_launch_failed: "Could not start or connect to pleed. Check the Windows launcher or start pleed manually and try again.",
  recorder_error_call_changed: "The active call changed. Open the intended call and try again.",
  recorder_error_busy: "This room already has a recording, or the bot is in another room.",
  recorder_error_unavailable: "The recording mode is unavailable. Join the call or check the recording settings.",
  recorder_error_chrome_unavailable: "Could not start the bot in Google Chrome on Windows.",
  recorder_error_invalid_room: "Open a supported Telemost room link.",
  recorder_error_excluded: "This meeting is on your exclude list.",
};

const ru: Record<keyof typeof en, string> = {
  recorder_choice: "Выберите способ записи",
  recorder_guest: "Пригласить бота",
  recorder_personal: "Записать с моей вкладки",
  recorder_notice: "Предупредите участников, что pleed запишет звук для стенограммы. Затем подтвердите начало записи.",
  recorder_confirm: "Участники предупреждены. Начать запись",
  recorder_back: "Назад",
  recorder_dismiss: "Закрыть",
  recorder_preparing: "Подключаемся к pleed…",
  recorder_error_launch_failed: "Не удалось запустить pleed или подключиться к нему. Проверьте запуск из Chrome или запустите pleed вручную и повторите.",
  recorder_error_call_changed: "Активный созвон сменился. Откройте нужную встречу и повторите.",
  recorder_error_busy: "В этой комнате уже идёт запись или бот занят в другой комнате.",
  recorder_error_unavailable: "Режим записи недоступен. Войдите во встречу или проверьте настройки записи.",
  recorder_error_chrome_unavailable: "Не удалось запустить бота в Google Chrome на Windows.",
  recorder_error_invalid_room: "Откройте ссылку на поддерживаемую комнату Телемоста.",
  recorder_error_excluded: "Эта встреча в списке исключений.",
};

export const recordingChoiceText = { en, ru } satisfies Record<Lang, typeof en>;
