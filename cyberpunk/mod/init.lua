--[[
AIbot für Cyberpunk 2077: a Cyber Engine Tweaks mod that shows the game's Chinese subtitle lines in a window of its own,
with pinyin above the words; with CET's overlay open, a word under the mouse shows its meaning (CC-CEDICT, built in)
and a click keeps it in the vocabulary list. The German line below comes from the companion (AIbot-Begleiter.cmd),
which also keeps the words in the AIbot library ("cp-cyberpunk2077"), like the Netflix extension does. A mod can't go
online, so the two talk through files in this folder:
  requests.tsv      lines to translate (the mod appends)        translations.tsv  line \t translation (the companion)
  words.tsv         the words kept here (the mod writes)         cloud.tsv         the words in the AIbot library
  companion.txt     the companion's heartbeat and sync state
The lines are caught where the game hands them to its subtitle widget (SubtitleLineLogicController.SetLineData).
]]

local AIbot = {
    lines = {},          -- { text, speaker, tokens }
    view = nil,          -- index into lines while looking back, nil for the latest
    dict = {},           -- word -> "pinyin\tmeaning\tpinyin\tmeaning..."
    dictReady = false,
    words = {},          -- word -> { word, pinyin, meaning, line, addedAt, updatedAt, deleted }
    translations = {},   -- line -> translation
    requested = {},
    overlay = false,
    showVocab = false,
    settings = { enabled = true, pause = true, scale = 1.6, width = 0.56 },
    companion = { seen = 0, state = "" },
}

local MAX_WORD = 6
local MAX_LINES = 200
local PARTICLES = {}
for char in ("吧吗嗎呢了的啊着著过過么麼呀啦嘛哦喔呗唄咯"):gmatch("[%z\1-\127\194-\244][\128-\191]*") do PARTICLES[char] = true end

local function now()
    local ok, t = pcall(os.time)
    return ok and t or 0
end

local function clean(text)
    return (tostring(text or ""):gsub("[\t\r\n]+", " "))
end

local function chars(text)
    local list = {}
    for char in text:gmatch("[%z\1-\127\194-\244][\128-\191]*") do list[#list + 1] = char end
    return list
end

-- Han characters (U+2E80 to U+9FFF and the supplementary planes) start with bytes E2 BA.. to E9, or F0.
local function isHan(char)
    local b1, b2 = char:byte(1, 2)
    if not b1 or #char < 3 then return false end
    if b1 >= 0xE3 and b1 <= 0xE9 then return true end
    if b1 == 0xE2 and b2 >= 0xBA then return true end
    return b1 == 0xF0
end

--[[ the dictionary: cedict.tsv, word \t pinyin \t meaning (\t pinyin \t meaning ...), read a part per frame ]]

local dictLines = nil

local function loadDictionaryStep(count)
    if AIbot.dictReady then return end
    if not dictLines then
        local file = io.open("cedict.tsv", "r")
        if not file then AIbot.dictReady = true; AIbot.dictMissing = true; return end
        AIbot.dictFile = file
        dictLines = file:lines()
    end
    for _ = 1, count do
        local line = dictLines()
        if not line then
            AIbot.dictFile:close()
            AIbot.dictReady = true
            for _, entry in ipairs(AIbot.lines) do entry.tokens = nil end
            return
        end
        local tab = line:find("\t", 1, true)
        if tab then AIbot.dict[line:sub(1, tab - 1)] = line:sub(tab + 1) end
    end
end

local function readings(word)
    local raw = AIbot.dict[word]
    if not raw then return {} end
    local parts, list = {}, {}
    for part in (raw .. "\t"):gmatch("(.-)\t") do parts[#parts + 1] = part end
    for i = 1, #parts - 1, 2 do list[#list + 1] = { pinyin = parts[i], meaning = parts[i + 1] } end
    return list
end

local function pinyinOf(word)
    local list = readings(word)
    if list[1] then return list[1].pinyin end
    local parts = {}
    for _, char in ipairs(chars(word)) do
        local one = readings(char)[1]
        if one then parts[#parts + 1] = one.pinyin end
    end
    return table.concat(parts, " ")
end

local function meaningOf(word)
    local list = readings(word)
    if #list == 0 then
        local parts = {}
        for _, char in ipairs(chars(word)) do
            local one = readings(char)[1]
            if one then parts[#parts + 1] = char .. " " .. one.meaning end
        end
        return table.concat(parts, "; ")
    end
    local parts = {}
    for i = 1, math.min(#list, 3) do parts[#parts + 1] = (#list > 1 and (list[i].pinyin .. ": ") or "") .. list[i].meaning end
    return table.concat(parts, " | ")
end

--[[ a line in words: the longest dictionary word from each place on; other text in runs of its own ]]

local function split(text)
    local list, tokens, i = chars(text), {}, 1
    while i <= #list do
        local char = list[i]
        if isHan(char) or AIbot.dict[char] then
            local found = 1
            for length = math.min(MAX_WORD, #list - i + 1), 2, -1 do
                if AIbot.dict[table.concat(list, "", i, i + length - 1)] then found = length; break end
            end
            local word = table.concat(list, "", i, i + found - 1)
            tokens[#tokens + 1] = { text = word, word = true, pinyin = pinyinOf(word) }
            i = i + found
        else
            local j = i
            while j + 1 <= #list and not (isHan(list[j + 1]) or AIbot.dict[list[j + 1]]) do j = j + 1 end
            tokens[#tokens + 1] = { text = table.concat(list, "", i, j), word = false, pinyin = "" }
            i = j + 1
        end
    end
    return tokens
end

--[[ files shared with the companion ]]

local function appendFile(name, text)
    local file = io.open(name, "a")
    if file then file:write(text); file:close() end
end

local function fields(line)
    local list = {}
    for part in (line .. "\t"):gmatch("(.-)\t") do list[#list + 1] = part end
    return list
end

local function readWords(name)
    local file = io.open(name, "r")
    if not file then return nil end
    local content = file:read("*a")
    file:close()
    content = content:gsub("^\239\187\191", "")
    local list = {}
    for line in content:gmatch("[^\r\n]+") do
        local f = fields(line)
        if f[1] and f[1] ~= "" then
            list[#list + 1] = {
                word = f[1], pinyin = f[2] or "", meaning = f[3] or "", line = f[4] or "",
                addedAt = tonumber(f[5]) or 0, updatedAt = tonumber(f[6]) or 0, deleted = f[7] == "1",
            }
        end
    end
    return list, #content
end

local function saveWords()
    local rows = {}
    for _, w in pairs(AIbot.words) do
        rows[#rows + 1] = table.concat({ clean(w.word), clean(w.pinyin), clean(w.meaning), clean(w.line),
            tostring(w.addedAt), tostring(w.updatedAt), w.deleted and "1" or "0" }, "\t")
    end
    table.sort(rows)
    local file = io.open("words.tsv", "w")
    if file then file:write(table.concat(rows, "\n"), "\n"); file:close() end
end

local cloudSize = -1

local function mergeCloud()
    local list, size = readWords("cloud.tsv")
    if not list or size == cloudSize then return end
    cloudSize = size
    local changed = false
    for _, w in ipairs(list) do
        local mine = AIbot.words[w.word]
        if not mine or w.updatedAt > mine.updatedAt then AIbot.words[w.word] = w; changed = true end
    end
    if changed then saveWords() end
end

local translationsAt = 0
local translationsRest = ""

local function readTranslations()
    local file = io.open("translations.tsv", "r")
    if not file then return end
    local size = file:seek("end")
    if size < translationsAt then translationsAt = 0; translationsRest = "" end
    if size > translationsAt then
        file:seek("set", translationsAt)
        local text = translationsRest .. file:read("*a")
        translationsAt = size
        local last = 1
        for line, stop in text:gmatch("([^\n]*)\n()") do
            local f = fields((line:gsub("\r$", ""):gsub("^\239\187\191", "")))
            if f[1] and f[2] then AIbot.translations[f[1]] = f[2] end
            last = stop
        end
        translationsRest = text:sub(last)
    end
    file:close()
end

local function readCompanion()
    local file = io.open("companion.txt", "r")
    if not file then return end
    local seen = tonumber(file:read("*l") or "") or 0
    local state = file:read("*l") or ""
    file:close()
    AIbot.companion.seen = seen
    AIbot.companion.state = (state:gsub("^\239\187\191", ""))
end

--[[ the subtitle lines ]]

local function lineText(line)
    local text = ""
    -- Lines in other languages (translated by V's Kiroshi implant) carry their translation apart.
    local ok, display = pcall(function() return scnDialogLineData.GetDisplayText(line) end)
    if ok and display and display.translation and display.translation ~= "" then
        text = (display.preTranslatedText or "") .. display.translation .. (display.postTranslatedText or "")
    end
    if text == "" then text = tostring(line.text or "") end
    text = text:gsub("<[^>]*>", ""):gsub("%s+", " "):gsub("^ ", ""):gsub(" $", "")
    return text
end

local function speakerOf(line)
    local name = tostring(line.speakerName or "")
    if name == "" then
        local ok, value = pcall(function() return line.speaker and line.speaker:GetDisplayName() end)
        if ok and value then name = tostring(value) end
    end
    if name:find("^LocKey#") then
        local ok, value = pcall(GetLocalizedText, name)
        name = ok and value or ""
    end
    return name
end

local function addLine(text, speaker)
    if text == "" then return end
    local last = AIbot.lines[#AIbot.lines]
    if last and last.text == text then return end
    AIbot.lines[#AIbot.lines + 1] = { text = text, speaker = speaker }
    if #AIbot.lines > MAX_LINES then table.remove(AIbot.lines, 1); if AIbot.view then AIbot.view = math.max(1, AIbot.view - 1) end end
    if not AIbot.translations[text] and not AIbot.requested[text] then
        AIbot.requested[text] = true
        appendFile("requests.tsv", clean(text) .. "\n")
    end
    if AIbot.logged == nil or AIbot.logged < 3 then
        AIbot.logged = (AIbot.logged or 0) + 1
        print("[AIbot] Untertitel: " .. text)
    end
end

local function shownLine()
    return AIbot.lines[AIbot.view or #AIbot.lines]
end

local function step(by)
    if #AIbot.lines == 0 then return end
    local at = (AIbot.view or #AIbot.lines) + by
    if at >= #AIbot.lines then AIbot.view = nil else AIbot.view = math.max(1, at) end
end

local function keep(token, line)
    local existing = AIbot.words[token.text]
    if existing and not existing.deleted then return end
    local t = now() * 1000
    AIbot.words[token.text] = {
        word = token.text, pinyin = token.pinyin, meaning = meaningOf(token.text),
        line = (line.speaker ~= "" and (line.speaker .. ": ") or "") .. line.text,
        addedAt = existing and existing.addedAt or t, updatedAt = t, deleted = false,
    }
    saveWords()
end

local function forget(word)
    local existing = AIbot.words[word]
    if not existing then return end
    existing.deleted = true
    existing.updatedAt = now() * 1000
    saveWords()
end

local function vocabulary()
    local list = {}
    for _, w in pairs(AIbot.words) do if not w.deleted then list[#list + 1] = w end end
    table.sort(list, function(a, b) return a.addedAt > b.addedAt end)
    return list
end

--[[ pausing while the overlay is open ]]

local function pause(on)
    if not AIbot.settings.pause then on = false end
    if on == AIbot.paused then return end
    local ok = pcall(function()
        local time = Game.GetTimeSystem()
        if on then time:SetTimeDilation("aibot", 0.0000001) else time:UnsetTimeDilation("aibot", "None") end
    end)
    AIbot.paused = on and ok
end

--[[ the windows ]]

local function flags(extra)
    local value = ImGuiWindowFlags.NoTitleBar + ImGuiWindowFlags.NoCollapse + ImGuiWindowFlags.AlwaysAutoResize
        + ImGuiWindowFlags.NoScrollbar + ImGuiWindowFlags.NoFocusOnAppearing
    if not AIbot.overlay then value = value + ImGuiWindowFlags.NoInputs end
    return value + (extra or 0)
end

local function drawTooltip(token)
    local saved = AIbot.words[token.text]
    ImGui.BeginTooltip()
    ImGui.PushTextWrapPos(420)
    ImGui.SetWindowFontScale(1.5)
    ImGui.Text(token.text)
    ImGui.SetWindowFontScale(1.1)
    local list = readings(token.text)
    if #list == 0 then
        ImGui.TextColored(1, 0.75, 0.3, 1, token.pinyin)
        ImGui.TextWrapped(meaningOf(token.text) ~= "" and meaningOf(token.text) or "(nicht im Wörterbuch)")
    end
    for i = 1, math.min(#list, 4) do
        ImGui.TextColored(1, 0.75, 0.3, 1, list[i].pinyin)
        ImGui.TextWrapped(list[i].meaning)
    end
    ImGui.SetWindowFontScale(0.9)
    ImGui.TextColored(0.6, 0.6, 0.6, 1, (saved and not saved.deleted) and "In der Vokabelliste" or "Klick: in die Vokabelliste")
    ImGui.PopTextWrapPos()
    ImGui.EndTooltip()
end

local function drawLine(line, width)
    if not line.tokens then line.tokens = split(line.text) end
    local scale = AIbot.settings.scale
    local x, first = 0, true
    for _, token in ipairs(line.tokens) do
        ImGui.SetWindowFontScale(scale)
        local wordWidth = ImGui.CalcTextSize(token.text)
        ImGui.SetWindowFontScale(scale * 0.55)
        local pinyinWidth = ImGui.CalcTextSize(token.pinyin)
        local w = math.max(wordWidth, pinyinWidth)
        if not first and x + w + 6 <= width then ImGui.SameLine(0, 6) else x = 0 end
        x = x + w + 6
        first = false
        ImGui.BeginGroup()
        ImGui.SetWindowFontScale(scale * 0.55)
        ImGui.TextColored(1, 0.75, 0.3, 1, token.pinyin ~= "" and token.pinyin or " ")
        ImGui.SetWindowFontScale(scale)
        local saved = token.word and AIbot.words[token.text] and not AIbot.words[token.text].deleted
        if saved then ImGui.TextColored(1, 0.9, 0.35, 1, token.text) else ImGui.Text(token.text) end
        ImGui.EndGroup()
        if AIbot.overlay and token.word then
            if ImGui.IsItemHovered() then drawTooltip(token) end
            if ImGui.IsItemClicked() then keep(token, line) end
        end
    end
    ImGui.SetWindowFontScale(1)
end

local function drawSubtitles()
    local line = shownLine()
    if not line and not AIbot.overlay then return end
    local screenW, screenH = GetDisplayResolution()
    local width = math.floor(screenW * AIbot.settings.width)
    ImGui.SetNextWindowPos((screenW - width) / 2, screenH * 0.05, ImGuiCond.FirstUseEver)
    ImGui.SetNextWindowBgAlpha(0.62)
    if ImGui.Begin("AIbot Untertitel", flags()) then
        if not line then
            ImGui.TextColored(0.7, 0.7, 0.7, 1, AIbot.dictMissing and "cedict.tsv fehlt im Mod-Ordner."
                or "AIbot: wartet auf die erste Untertitelzeile (Spielsprache Chinesisch, Untertitel an).")
        else
            if line.speaker ~= "" then
                ImGui.SetWindowFontScale(1.1)
                ImGui.TextColored(0.55, 0.85, 1, 1, line.speaker)
                ImGui.SetWindowFontScale(1)
            end
            drawLine(line, width)
            ImGui.SetWindowFontScale(1.25)
            local translation = AIbot.translations[line.text]
            ImGui.PushTextWrapPos(width)
            if translation then
                ImGui.TextColored(0.85, 0.85, 0.85, 1, translation)
            elseif now() - AIbot.companion.seen > 20 then
                ImGui.TextColored(0.5, 0.5, 0.5, 1, "(Übersetzung: AIbot-Begleiter.cmd starten)")
            else
                ImGui.TextColored(0.5, 0.5, 0.5, 1, "…")
            end
            ImGui.PopTextWrapPos()
            ImGui.SetWindowFontScale(1)
        end
        if AIbot.overlay then
            ImGui.Separator()
            if ImGui.Button("<") then step(-1) end
            ImGui.SameLine()
            if ImGui.Button(">") then step(1) end
            ImGui.SameLine()
            ImGui.Text(#AIbot.lines > 0 and string.format("Zeile %d / %d", AIbot.view or #AIbot.lines, #AIbot.lines) or "")
            ImGui.SameLine()
            if ImGui.Button(string.format("Vokabeln (%d)", #vocabulary())) then AIbot.showVocab = not AIbot.showVocab end
            ImGui.SameLine()
            local value, pressed = ImGui.Checkbox("Anhalten, solange das Overlay offen ist", AIbot.settings.pause)
            if pressed then AIbot.settings.pause = value; pause(value) end
            ImGui.TextColored(0.55, 0.55, 0.55, 1, "Maus auf ein Wort: Bedeutung · Klick: merken · Fenster verschiebbar")
        end
    end
    ImGui.End()
end

local function drawVocabulary()
    if not (AIbot.showVocab and AIbot.overlay) then return end
    local screenW, screenH = GetDisplayResolution()
    ImGui.SetNextWindowPos(screenW - 480, screenH * 0.15, ImGuiCond.FirstUseEver)
    ImGui.SetNextWindowSize(440, screenH * 0.6, ImGuiCond.FirstUseEver)
    if ImGui.Begin("AIbot Vokabeln", ImGuiWindowFlags.NoCollapse) then
        local state = now() - AIbot.companion.seen > 20 and "Begleiter aus: nur auf diesem PC" or AIbot.companion.state
        ImGui.TextColored(0.55, 0.55, 0.55, 1, state)
        ImGui.Separator()
        local list = vocabulary()
        if #list == 0 then ImGui.TextWrapped("Noch keine Wörter. Overlay offen, Klick auf ein Wort im Untertitel.") end
        for i, w in ipairs(list) do
            ImGui.SetWindowFontScale(1.4)
            ImGui.Text(w.word)
            ImGui.SetWindowFontScale(1)
            ImGui.SameLine()
            ImGui.TextColored(1, 0.75, 0.3, 1, w.pinyin)
            ImGui.SameLine()
            if ImGui.SmallButton("x##" .. i) then forget(w.word) end
            ImGui.PushTextWrapPos(0)
            ImGui.TextWrapped(w.meaning)
            ImGui.TextColored(0.55, 0.55, 0.55, 1, w.line)
            ImGui.PopTextWrapPos()
            ImGui.Separator()
        end
    end
    ImGui.End()
end

--[[ CET events ]]

local timers = { files = 0, cloud = 0 }

registerForEvent("onInit", function()
    local list = readWords("words.tsv") or {}
    for _, w in ipairs(list) do AIbot.words[w.word] = w end
    readTranslations()
    readCompanion()
    -- After the game has stored the line in m_lineData (before, it still holds the previous one).
    ObserveAfter("SubtitleLineLogicController", "SetLineData", function(self)
        if not AIbot.settings.enabled then return end
        local ok, err = pcall(function()
            local line = self.m_lineData
            if line then addLine(lineText(line), speakerOf(line)); AIbot.view = nil end
        end)
        if not ok and not AIbot.reported then AIbot.reported = true; print("[AIbot] Fehler beim Lesen einer Zeile: " .. tostring(err)) end
    end)
    print("[AIbot] geladen")
end)

registerForEvent("onUpdate", function(delta)
    loadDictionaryStep(3000)
    timers.files = timers.files + delta
    timers.cloud = timers.cloud + delta
    if timers.files > 0.5 then timers.files = 0; readTranslations() end
    if timers.cloud > 4 then timers.cloud = 0; readCompanion(); mergeCloud() end
end)

registerForEvent("onOverlayOpen", function() AIbot.overlay = true; pause(true) end)
registerForEvent("onOverlayClose", function() AIbot.overlay = false; pause(false) end)
registerForEvent("onShutdown", function() pause(false) end)

registerForEvent("onDraw", function()
    if not AIbot.settings.enabled then return end
    drawSubtitles()
    drawVocabulary()
end)

registerHotkey("aibotToggle", "Untertitel-Fenster ein/aus", function()
    AIbot.settings.enabled = not AIbot.settings.enabled
end)
registerHotkey("aibotPrevious", "Vorige Zeile", function() step(-1) end)
registerHotkey("aibotNext", "Nächste Zeile", function() step(1) end)

-- For the tests outside the game.
return AIbot
