var WEEKLY_SOURCE_URL = "https://www.kszionch.org.tw/weekly/";
var WEEKLY_SOURCE_COLUMN = 8;

function doPost(e) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return jsonResponse_({ result: "error", message: "系統忙碌中，請稍後再試。" });
  }

  try {
    if (!e || !e.postData || !e.postData.contents) {
      throw new Error("缺少請求資料");
    }

    var data = JSON.parse(e.postData.contents);
    var action = data.action || "create";

    if (action === "syncWeekly") {
      return jsonResponse_(syncWeeklyActivities_());
    }

    var sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
    var imageUrl = data.image || "";

    if (data.file_image && data.file_image.data) {
      var folder = DriveApp.getRootFolder();
      var decoded = Utilities.base64Decode(data.file_image.data);
      var blob = Utilities.newBlob(decoded, data.file_image.type, data.file_image.name);
      var file = folder.createFile(blob);
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      imageUrl = "https://drive.google.com/thumbnail?sz=w1280&id=" + file.getId();
    }

    if (action === "create") {
      sheet.appendRow([
        data.date,
        data.displayDate,
        data.title,
        data.category || "",
        data.status,
        data.link,
        imageUrl
      ]);
      return jsonResponse_({ result: "success" });
    }

    if (action === "edit") {
      var rowIndex = data.rowIndex;
      if (!rowIndex) {
        var values = sheet.getDataRange().getValues();
        for (var i = 1; i < values.length; i++) {
          if (values[i][2] == data.old_title) {
            rowIndex = i + 1;
            break;
          }
        }
      }

      if (rowIndex) {
        sheet.getRange(rowIndex, 1, 1, 7).setValues([[
          data.date,
          data.displayDate,
          data.title,
          data.category || "",
          data.status,
          data.link,
          imageUrl
        ]]);
        return jsonResponse_({ result: "success" });
      }
      return jsonResponse_({ result: "error", message: "找不到指定列" });
    }

    if (action === "delete") {
      if (data.rowIndex) {
        sheet.deleteRow(data.rowIndex);
        return jsonResponse_({ result: "success" });
      }
      return jsonResponse_({ result: "error", message: "找不到列以刪除" });
    }

    return jsonResponse_({ result: "error", message: "不支援的操作" });
  } catch (err) {
    return jsonResponse_({ result: "error", message: String(err) });
  } finally {
    lock.releaseLock();
  }
}

function jsonResponse_(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

function syncWeeklyActivities_() {
  var response = UrlFetchApp.fetch(WEEKLY_SOURCE_URL, {
    muteHttpExceptions: true,
    followRedirects: true
  });
  if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
    throw new Error("週報來源回應錯誤：" + response.getResponseCode());
  }

  var html = response.getContentText("UTF-8");
  var issueDate = getWeeklyIssueDate_(html);
  if (!issueDate) {
    throw new Error("無法從週報頁面辨識週報日期，已停止同步以避免寫入錯誤資料。");
  }

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  var rows = sheet.getDataRange().getValues();
  var knownKeys = {};
  for (var i = 1; i < rows.length; i++) {
    if (rows[i][WEEKLY_SOURCE_COLUMN - 1]) {
      knownKeys[String(rows[i][WEEKLY_SOURCE_COLUMN - 1])] = true;
    }
  }

  var candidates = extractWeeklyActivities_(html, issueDate);
  var added = 0;
  var skipped = 0;

  candidates.forEach(function (item) {
    if (knownKeys[item.sourceKey]) {
      skipped++;
      return;
    }

    sheet.appendRow([
      item.date,
      item.displayDate,
      item.title,
      "教會活動",
      item.status,
      item.link,
      item.image,
      item.sourceKey
    ]);
    knownKeys[item.sourceKey] = true;
    added++;
  });

  return {
    result: "success",
    issueDate: issueDate.key,
    added: added,
    skipped: skipped
  };
}

function weeklySyncFromSource() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    throw new Error("系統忙碌中，週報排程同步未執行。");
  }

  try {
    return syncWeeklyActivities_();
  } finally {
    lock.releaseLock();
  }
}

function installWeeklySyncTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === "weeklySyncFromSource") {
      ScriptApp.deleteTrigger(trigger);
    }
  });

  ScriptApp.newTrigger("weeklySyncFromSource")
    .timeBased()
    .onWeekDay(ScriptApp.WeekDay.SUNDAY)
    .atHour(8)
    .create();
}

function getWeeklyIssueDate_(html) {
  var titleMatch = html.match(/<title[^>]*>\s*(\d{4})[./-](\d{1,2})[./-](\d{1,2})/i);
  var text = titleMatch ? titleMatch[0] : html;
  var match = text.match(/(\d{4})[./-](\d{1,2})[./-](\d{1,2})/);
  if (!match) return null;

  var year = Number(match[1]);
  var month = Number(match[2]);
  var day = Number(match[3]);
  var date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }

  return {
    date: date,
    key: Utilities.formatDate(date, Session.getScriptTimeZone(), "yyyy-MM-dd"),
    shortDate: Utilities.formatDate(date, Session.getScriptTimeZone(), "MM/dd")
  };
}

function extractWeeklyActivities_(html, issueDate) {
  var sections = html.match(/<section\b[\s\S]*?<\/section>/gi) || [];
  var today = new Date();
  today.setHours(0, 0, 0, 0);
  var result = [];
  var seen = {};

  sections.forEach(function (section) {
    var headingMatch = section.match(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i);
    if (!headingMatch) return;

    var title = cleanHtmlText_(headingMatch[1]);
    if (!title || /策略|統計|時間表|收支表|詩歌|服事表|奉獻/.test(title)) return;

    var formMatch = section.match(/<a\b[^>]*href=["']([^"']*(?:docs\.google\.com\/forms|forms\.gle)[^"']*)["'][^>]*>/i);
    var hasActivityTitle = /報名|活動|營會|特會|課程|講座|工作坊|慶典/.test(title);
    if (!formMatch && !hasActivityTitle) return;

    var eventDates = findFutureDates_(cleanHtmlText_(section), today, issueDate);
    if (!formMatch && eventDates.length === 0) return;

    var sourceKey = "weekly:" + issueDate.key + ":" + title;
    if (seen[sourceKey]) return;
    seen[sourceKey] = true;

    var deadline = eventDates.length
      ? eventDates[eventDates.length - 1].date
      : addDays_(today, 7);
    var displayDate = eventDates.length
      ? eventDates.slice(0, 2).map(function (item) { return item.label; }).join(" ～ ")
      : "詳情請見週報（" + issueDate.shortDate + "）";
    var imageMatch = section.match(/<img\b[^>]*src=["']([^"']+)["']/i);
    var link = formMatch ? resolveWeeklyUrl_(formMatch[1]) : WEEKLY_SOURCE_URL;

    result.push({
      sourceKey: sourceKey,
      title: title,
      date: Utilities.formatDate(deadline, Session.getScriptTimeZone(), "yyyy/MM/dd"),
      displayDate: displayDate,
      status: formMatch ? "報名中" : "籌備中",
      link: link,
      image: imageMatch ? resolveWeeklyUrl_(imageMatch[1]) : ""
    });
  });

  return result;
}

function findFutureDates_(text, today, issueDate) {
  var matches = text.match(/20\d{2}[\/.-]\d{1,2}[\/.-]\d{1,2}|(?:20\d{2}\s*年\s*)?\d{1,2}\s*(?:\/|月|[.-])\s*\d{1,2}\s*日?/g) || [];
  var result = [];
  var seen = {};
  var issueYear = issueDate.date.getFullYear();
  var issueMonth = issueDate.date.getMonth() + 1;

  matches.forEach(function (value) {
    var fullDate = value.match(/(20\d{2})[\/.-](\d{1,2})[\/.-](\d{1,2})/);
    var localDate = value.match(/(?:(20\d{2})\s*年\s*)?(\d{1,2})\s*(?:\/|月|[.-])\s*(\d{1,2})\s*日?/);
    var parts = fullDate || localDate;
    if (!parts) return;

    var hasYear = fullDate || parts[1];
    var year = hasYear ? Number(parts[1]) : issueYear;
    var month = Number(parts[2]);
    var day = Number(parts[3]);
    if (!hasYear && issueMonth - month > 6) year++;
    var date = new Date(year, month - 1, day);
    if (date.getMonth() !== month - 1 || date.getDate() !== day) return;
    if (date < today) return;

    var key = Utilities.formatDate(date, Session.getScriptTimeZone(), "yyyy-MM-dd");
    if (seen[key]) return;
    seen[key] = true;
    result.push({
      date: date,
      label: Utilities.formatDate(date, Session.getScriptTimeZone(), "MM/dd")
    });
  });

  result.sort(function (a, b) { return a.date - b.date; });
  return result;
}

function cleanHtmlText_(value) {
  return decodeHtmlEntities_(String(value)
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " "))
    .trim();
}

function decodeHtmlEntities_(value) {
  var named = {
    "&amp;": "&",
    "&quot;": "\"",
    "&#39;": "'",
    "&lt;": "<",
    "&gt;": ">"
  };
  return value
    .replace(/&(?:amp|quot|lt|gt);|&#39;/gi, function (entity) {
      return named[entity.toLowerCase()] || entity;
    })
    .replace(/&#(\d+);/g, function (entity, code) {
      return String.fromCharCode(Number(code));
    });
}

function resolveWeeklyUrl_(path) {
  if (/^https?:\/\//i.test(path)) return path;
  if (path.indexOf("//") === 0) return "https:" + path;
  if (path.charAt(0) === "/") return "https://www.kszionch.org.tw" + path;
  return "https://www.kszionch.org.tw/weekly/" + path.replace(/^\.\//, "");
}

function addDays_(date, days) {
  var result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function grantDrivePermission() {
  var folder = DriveApp.getRootFolder();
  var temp = folder.createFile("perm_test.txt", "ok");
  temp.setTrashed(true);
}
