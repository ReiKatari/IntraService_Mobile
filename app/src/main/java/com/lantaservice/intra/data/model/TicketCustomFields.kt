package com.lantaservice.intra.data.model

import androidx.compose.runtime.Immutable
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.UUID

@Immutable
@Serializable
data class TaskTypeComboBoxOption(
    val id: Int,
    val name: String,
    val parentId: Int? = null,
    val path: String = ""
)

@Immutable
@Serializable
data class TaskTypeFieldDef(
    val id: Int,
    val name: String,
    val fieldTypeId: Int = 1,
    val isRequired: Boolean = false,
    val defaultValue: String = "",
    val rights: Int = 0,
    val options: List<TaskTypeComboBoxOption> = emptyList()
)

@Immutable
@Serializable
data class TicketPartItemRow(
    val id: String = UUID.randomUUID().toString(),
    val partNumber: String = "",
    val ut: String = "",
    val quantity: String = ""
) {
    val isBlankRow: Boolean
        get() = partNumber.isBlank() && ut.isBlank() && quantity.isBlank()

    val isQuantityPositive: Boolean
        get() = (quantity.trim().toIntOrNull() ?: 0) > 0

    val isCompleteRow: Boolean
        get() = partNumber.isNotBlank() && ut.isNotBlank() && isQuantityPositive

    val isIncompleteRow: Boolean
        get() = !isBlankRow && !isCompleteRow
}

@Immutable
data class TicketCustomFieldsMeta(
    val typeId: Int? = null,
    val serviceId: Int? = null,
    val typeName: String = "",
    val partNumberField: TaskTypeFieldDef? = null,
    val utField: TaskTypeFieldDef? = null,
    val quantityField: TaskTypeFieldDef? = null,
    val combinedItemsField: TaskTypeFieldDef? = null,
    val warehouseField: TaskTypeFieldDef? = null,
    val bwCounterField: TaskTypeFieldDef? = null,
    val colorCounterField: TaskTypeFieldDef? = null,
    val initialFieldValues: Map<Int, String> = emptyMap()
) {
    val hasPartsFields: Boolean
        get() = partNumberField != null || utField != null || quantityField != null || combinedItemsField != null
}

@Immutable
data class WarehouseSelectionState(
    val visibleOptions: List<TaskTypeComboBoxOption> = emptyList(),
    val selectedOption: TaskTypeComboBoxOption? = null,
    val autoSelected: Boolean = false,
    val usingGeneralFallback: Boolean = false,
    val shouldEnableOtherWarehouse: Boolean = false
)

@Immutable
data class CustomFieldsPayloadResult(
    val fieldValues: Map<String, String> = emptyMap(),
    val comboNameFallbacks: Map<String, String> = emptyMap(),
    val numericFieldKeys: Set<String> = emptySet(),
    val fallbackCommentLines: List<String> = emptyList(),
    val humanFallbackLines: List<String> = emptyList()
)

object IntraCustomFieldsLogic {
    private val whitespaceRegex = Regex("\\s+")
    private val fieldKeyRegex = Regex("^Field(\\d+)$", RegexOption.IGNORE_CASE)
    private val xmlFieldRegex = Regex("<field\\s+id=\"(\\d+)\"\\s*>([\\s\\S]*?)</field>", RegexOption.IGNORE_CASE)
    private val titleCaseCyrillicRegex = Regex("^[А-ЯЁ][а-яё]{1,}$")
    private val utCodeSuffixRegex = Regex("\\s+УТ\\d+.*$", RegexOption.IGNORE_CASE)

    private val nonPersonWords = setOf(
        "склад", "мед", "банк", "промсвязьбанк", "согаз", "русгидро",
        "оборудование", "аренда", "аренду", "для", "сдачи", "офис",
        "центр", "центральный", "филиал", "отдел", "сервис", "климат",
        "москва", "самара", "краснодар", "хакасия", "екатеринбург",
        "оренбург", "сыктывкар", "ростов", "казань", "новосибирск",
        "пермь", "уфа", "воронеж", "волгоград", "тюмень", "омск",
        "челябинск", "красноярск", "иркутск", "сочи", "тула", "рязань",
        "тверь", "ярославль", "киржач", "нижний", "новгород",
        "петербург", "санкт", "спб", "мск", "рф", "россия",
        "регион", "город", "область", "край", "республика",
        "резерв", "общий", "основной", "транзит", "возврат",
        "брак", "зип", "картридж", "картриджи", "ремонт",
        "подмена", "подменный", "тест", "тестовый", "тестовая"
    )

    fun normalizeName(raw: String?): String {
        return raw.orEmpty()
            .trim()
            .replace('ё', 'е')
            .replace('Ё', 'Е')
            .replace(whitespaceRegex, " ")
            .lowercase()
    }

    fun resolveTabForFilter(
        filter: TicketFilter,
        currentTabIsRepaired: Boolean,
        observerOpenCount: Int? = null,
        observerDoneCount: Int? = null
    ): Boolean {
        return when (filter) {
            TicketFilter.CLOSED -> true
            TicketFilter.REQUIRES_DOCUMENT -> false
            TicketFilter.ALL -> currentTabIsRepaired
            TicketFilter.OBSERVER -> {
                if (observerOpenCount != null && observerDoneCount != null) {
                    if (currentTabIsRepaired && observerDoneCount == 0 && observerOpenCount > 0) false
                    else if (!currentTabIsRepaired && observerOpenCount == 0 && observerDoneCount > 0) true
                    else currentTabIsRepaired
                } else {
                    currentTabIsRepaired
                }
            }
        }
    }

    fun isWithinLast30Days(
        rawDate: String?,
        formattedDate: String? = null,
        nowMillis: Long = System.currentTimeMillis()
    ): Boolean {
        val raw = rawDate?.trim().orEmpty()
        val fmt = formattedDate?.trim().orEmpty()
        if (raw.isEmpty() && fmt.isEmpty()) return true
        val parsed = parseFlexibleDateEpochMs(raw) ?: parseFlexibleDateEpochMs(fmt) ?: return true
        val minMs = nowMillis - 30L * 24L * 3600L * 1000L
        val maxMs = nowMillis + 24L * 3600L * 1000L
        return parsed in minMs..maxMs
    }

    fun thirtyDaysAgoIsoDate(nowMillis: Long = System.currentTimeMillis()): String {
        val zone = ZoneId.systemDefault()
        val date = Instant.ofEpochMilli(nowMillis - 30L * 24L * 3600L * 1000L)
            .atZone(zone)
            .toLocalDate()
        return date.format(DateTimeFormatter.ISO_LOCAL_DATE)
    }

    fun parseFlexibleDateEpochMs(raw: String?): Long? {
        val clean = raw?.trim().orEmpty()
        if (clean.isEmpty()) return null
        val zone = ZoneId.systemDefault()
        runCatching { return Instant.parse(clean).toEpochMilli() }
        runCatching { return OffsetDateTime.parse(clean).toInstant().toEpochMilli() }
        val dtPatterns = listOf(
            "yyyy-MM-dd'T'HH:mm:ss.SSS",
            "yyyy-MM-dd'T'HH:mm:ss",
            "yyyy-MM-dd HH:mm:ss",
            "yyyy-MM-dd'T'HH:mm",
            "yyyy-MM-dd HH:mm",
            "dd.MM.yyyy HH:mm:ss",
            "dd.MM.yyyy HH:mm"
        )
        for (pat in dtPatterns) {
            runCatching {
                val ldt = LocalDateTime.parse(clean, DateTimeFormatter.ofPattern(pat))
                return ldt.atZone(zone).toInstant().toEpochMilli()
            }
        }
        val dPatterns = listOf("yyyy-MM-dd", "dd.MM.yyyy")
        for (pat in dPatterns) {
            runCatching {
                val ld = LocalDate.parse(clean, DateTimeFormatter.ofPattern(pat))
                return ld.atTime(23, 59).atZone(zone).toInstant().toEpochMilli()
            }
        }
        return null
    }

    fun parseTaskTypeFields(rootJson: JsonElement): List<TaskTypeFieldDef> {
        val rootObj = rootJson as? JsonObject ?: return emptyList()
        val taskTypeObj = rootObj.objIgnoreCase("TaskType") ?: rootObj
        val fieldsArr = taskTypeObj.arrayIgnoreCase("TaskTypeFields")
            ?: rootObj.arrayIgnoreCase("TaskTypeFields")
            ?: rootObj.arrayIgnoreCase("Data")
            ?: return emptyList()

        return fieldsArr.mapNotNull { el ->
            val obj = el as? JsonObject ?: return@mapNotNull null
            val id = obj.intIgnoreCase("Id") ?: return@mapNotNull null
            val name = obj.stringIgnoreCase("Name").orEmpty()
            val fieldTypeId = obj.intIgnoreCase("FieldTypeId") ?: 1
            val isRequired = obj.boolIgnoreCase("IsRequired") ?: false
            val defaultVal = obj.stringIgnoreCase("DefaultValue").orEmpty()
            val rights = obj.intIgnoreCase("Rights") ?: 0
            val comboArr = obj.arrayIgnoreCase("TaskTypeComboBoxes")
            val options = comboArr?.mapNotNull { cEl ->
                val cObj = cEl as? JsonObject ?: return@mapNotNull null
                val optId = cObj.intIgnoreCase("Id") ?: return@mapNotNull null
                val optName = cObj.stringIgnoreCase("Name")?.trim().orEmpty()
                if (optName.isEmpty()) return@mapNotNull null
                TaskTypeComboBoxOption(
                    id = optId,
                    name = optName,
                    parentId = cObj.intIgnoreCase("ParentId"),
                    path = cObj.stringIgnoreCase("Path").orEmpty()
                )
            }.orEmpty()
            TaskTypeFieldDef(
                id = id,
                name = name,
                fieldTypeId = fieldTypeId,
                isRequired = isRequired,
                defaultValue = defaultVal,
                rights = rights,
                options = options
            )
        }
    }

    fun extractCustomFieldValues(rootJson: JsonElement): Map<Int, String> {
        val rootObj = rootJson as? JsonObject ?: return emptyMap()
        val taskObj = rootObj.objIgnoreCase("Task") ?: rootObj
        val result = LinkedHashMap<Int, String>()

        val dataXml = taskObj.stringIgnoreCase("Data")
        if (!dataXml.isNullOrBlank()) {
            xmlFieldRegex.findAll(dataXml).forEach { m ->
                val fid = m.groupValues[1].toIntOrNull() ?: return@forEach
                val valText = decodeBasicXml(m.groupValues[2]).trim()
                if (valText.isNotEmpty()) {
                    result[fid] = valText
                }
            }
        }

        for ((k, v) in taskObj.entries) {
            val match = fieldKeyRegex.matchEntire(k) ?: continue
            val fid = match.groupValues[1].toIntOrNull() ?: continue
            val prim = v as? JsonPrimitive ?: continue
            if (prim is JsonNull) continue
            val text = prim.content.trim()
            if (text.isNotEmpty()) {
                result[fid] = text
            }
        }
        return result
    }

    fun resolveCustomFieldsMeta(
        typeId: Int?,
        serviceId: Int?,
        typeName: String?,
        fieldDefs: List<TaskTypeFieldDef>,
        fieldValues: Map<Int, String>
    ): TicketCustomFieldsMeta {
        val warehouseField = fieldDefs.firstOrNull {
            val n = normalizeName(it.name)
            n == "инженер отс" || n.contains("инженер отс")
        } ?: fieldDefs.firstOrNull {
            val n = normalizeName(it.name)
            it.fieldTypeId == 5 && n.contains("склад")
        }

        val partField = fieldDefs.firstOrNull {
            val n = normalizeName(it.name)
            n.contains("парт-номер") || n.contains("партномер") || n.contains("артикул")
        }

        val utField = fieldDefs.firstOrNull { f ->
            if (f.id == warehouseField?.id) return@firstOrNull false
            val n = normalizeName(f.name)
            if (n.contains("статус")) return@firstOrNull false
            n == "ут" || n.startsWith("ут ") || n.endsWith(" ут") ||
                n.contains("код ут") || n.contains("номер ут") || n.contains("(ут)")
        }

        val qtyField = fieldDefs.firstOrNull {
            val n = normalizeName(it.name)
            n.contains("количество") || n.contains("кол-во") || n.contains("кол.")
        }

        val combinedField = fieldDefs.firstOrNull {
            val n = normalizeName(it.name)
            n.contains("товары")
        }

        val counterFields = fieldDefs.filter {
            val n = normalizeName(it.name)
            n.contains("счетчик") || n.contains("counter")
        }
        val colorCounterField = counterFields.firstOrNull {
            val n = normalizeName(it.name)
            n.contains("цвет") || n.contains("color") || n.contains("цв.")
        }
        val bwCounterField = counterFields.firstOrNull { f ->
            if (f.id == colorCounterField?.id) return@firstOrNull false
            val n = normalizeName(f.name)
            n.contains("ч/б") || n.contains("чб") || n.contains("черн") || n.contains("моно") || n.contains("bw")
        } ?: counterFields.firstOrNull { f -> f.id != colorCounterField?.id }

        return TicketCustomFieldsMeta(
            typeId = typeId,
            serviceId = serviceId,
            typeName = typeName.orEmpty(),
            partNumberField = partField,
            utField = utField,
            quantityField = qtyField,
            combinedItemsField = combinedField,
            warehouseField = warehouseField,
            bwCounterField = bwCounterField,
            colorCounterField = colorCounterField,
            initialFieldValues = fieldValues
        )
    }

    fun parsePartRowsFromFields(meta: TicketCustomFieldsMeta): List<TicketPartItemRow> {
        val pRaw = meta.partNumberField?.let { meta.initialFieldValues[it.id] }.orEmpty()
        val uRaw = meta.utField?.let { meta.initialFieldValues[it.id] }.orEmpty()
        val qRaw = meta.quantityField?.let { meta.initialFieldValues[it.id] }.orEmpty()

        val pList = splitMultiLineOrSemicolon(pRaw)
        val uList = splitMultiLineOrSemicolon(uRaw)
        val qList = splitMultiLineOrSemicolon(qRaw)
        val count = maxOf(pList.size, uList.size, qList.size)
        if (count == 0) {
            return listOf(TicketPartItemRow())
        }
        return (0 until count).map { idx ->
            TicketPartItemRow(
                partNumber = pList.getOrElse(idx) { "" },
                ut = uList.getOrElse(idx) { "" },
                quantity = qList.getOrElse(idx) { "" }
            )
        }
    }

    fun extractEngineerNameParts(displayName: String?): Pair<String, String>? {
        val tokens = displayName.orEmpty()
            .replace('ё', 'е')
            .replace('Ё', 'Е')
            .replace(Regex("[^А-Яа-яA-Za-z\\s-]"), " ")
            .trim()
            .split(whitespaceRegex)
            .filter { it.length >= 2 }
        if (tokens.size < 2) return null
        return tokens[0].lowercase() to tokens[1].lowercase()
    }

    fun matchesEngineerWarehouse(warehouseName: String, engineerDisplayName: String?): Boolean {
        val parts = extractEngineerNameParts(engineerDisplayName) ?: return false
        val norm = warehouseName
            .replace('ё', 'е')
            .replace('Ё', 'Е')
            .lowercase()
        val tokens = norm.split(Regex("[^а-яa-z0-9]+")).filter { it.isNotEmpty() }.toSet()
        return parts.first in tokens && parts.second in tokens
    }

    fun hasPersonFullNamePrefix(warehouseName: String): Boolean {
        var prefix = warehouseName.trim()
        val parenIdx = prefix.indexOf('(')
        if (parenIdx >= 0) prefix = prefix.substring(0, parenIdx)
        val dashSepIdx = prefix.indexOf(" - ")
        if (dashSepIdx >= 0) prefix = prefix.substring(0, dashSepIdx)
        val commaIdx = prefix.indexOf(',')
        if (commaIdx >= 0) prefix = prefix.substring(0, commaIdx)
        prefix = utCodeSuffixRegex.replace(prefix, "").trim()

        if (prefix.isEmpty() || prefix.contains('-')) return false
        val tokens = prefix.split(whitespaceRegex).filter { it.isNotEmpty() }
        if (tokens.size !in 2..3) return false
        for (tok in tokens) {
            if (!titleCaseCyrillicRegex.matches(tok)) return false
            val normTok = tok.replace('ё', 'е').replace('Ё', 'Е').lowercase()
            if (normTok in nonPersonWords) return false
        }
        return true
    }

    fun resolveWarehouseSelection(
        warehouseField: TaskTypeFieldDef?,
        currentRawValue: String?,
        engineerDisplayName: String?,
        otherWarehouse: Boolean,
        previousSelection: TaskTypeComboBoxOption? = null,
        manualOverride: Boolean = false
    ): WarehouseSelectionState {
        val allOptions = warehouseField?.options.orEmpty()
        if (allOptions.isEmpty()) {
            return WarehouseSelectionState()
        }

        val personalMatches = allOptions.filter { matchesEngineerWarehouse(it.name, engineerDisplayName) }
        val generalOptions = allOptions.filter { !hasPersonFullNamePrefix(it.name) }

        val effectiveRaw = currentRawValue?.trim().orEmpty()
        val savedMatch = if (effectiveRaw.isNotEmpty()) {
            allOptions.firstOrNull {
                it.id.toString() == effectiveRaw || it.name.equals(effectiveRaw, ignoreCase = true)
            }
        } else {
            null
        }

        val baseFiltered = if (personalMatches.isNotEmpty()) {
            personalMatches
        } else {
            generalOptions.ifEmpty { allOptions }
        }
        val needUnlock = otherWarehouse || (savedMatch != null && baseFiltered.none { it.id == savedMatch.id })
        val visibleOptions = if (needUnlock) allOptions else baseFiltered

        val resolvedSelection: TaskTypeComboBoxOption?
        var autoSelected = false
        if (manualOverride && previousSelection != null) {
            resolvedSelection = allOptions.firstOrNull { it.id == previousSelection.id } ?: previousSelection
        } else if (manualOverride) {
            resolvedSelection = null
        } else if (savedMatch != null) {
            resolvedSelection = savedMatch
        } else if (!needUnlock && personalMatches.size == 1) {
            resolvedSelection = personalMatches.first()
            autoSelected = true
        } else {
            resolvedSelection = null
        }

        return WarehouseSelectionState(
            visibleOptions = visibleOptions,
            selectedOption = resolvedSelection,
            autoSelected = autoSelected,
            usingGeneralFallback = personalMatches.isEmpty() && !needUnlock,
            shouldEnableOtherWarehouse = needUnlock
        )
    }

    fun buildCustomFieldsUpdatePayload(
        meta: TicketCustomFieldsMeta,
        partRows: List<TicketPartItemRow>,
        warehouseOption: TaskTypeComboBoxOption?,
        includeWarehouse: Boolean,
        counterValue: String = "",
        colorCounterValue: String = ""
    ): CustomFieldsPayloadResult {
        val fieldMap = LinkedHashMap<String, String>()
        val nameFallbacks = LinkedHashMap<String, String>()
        val numericKeys = LinkedHashSet<String>()
        val commentLines = mutableListOf<String>()
        val humanLines = mutableListOf<String>()

        val cleanBw = counterValue.trim().filter { it.isDigit() }
        val cleanColor = colorCounterValue.trim().filter { it.isDigit() }
        if (cleanBw.isNotEmpty() && meta.bwCounterField != null) {
            val key = "Field${meta.bwCounterField.id}"
            fieldMap[key] = cleanBw
            if (meta.bwCounterField.fieldTypeId == 2) numericKeys += key
        }
        if (cleanColor.isNotEmpty() && meta.colorCounterField != null) {
            val key = "Field${meta.colorCounterField.id}"
            fieldMap[key] = cleanColor
            if (meta.colorCounterField.fieldTypeId == 2) numericKeys += key
        }

        val nonEmptyRows = partRows.filter { it.isCompleteRow }
        if (nonEmptyRows.isNotEmpty()) {
            val pVals = nonEmptyRows.map { it.partNumber.trim() }.filter { it.isNotEmpty() }
            val uVals = nonEmptyRows.map { it.ut.trim() }.filter { it.isNotEmpty() }
            val qVals = nonEmptyRows.map { it.quantity.trim() }.filter { it.isNotEmpty() }

            fun joinForField(field: TaskTypeFieldDef, values: List<String>, numericSumIfInt: Boolean = false): String {
                if (values.isEmpty()) return ""
                if (numericSumIfInt && field.fieldTypeId == 2) {
                    val sum = values.sumOf { it.toIntOrNull() ?: 0 }
                    return if (sum > 0) sum.toString() else values.first()
                }
                val sep = if (field.fieldTypeId == 7) "\n" else "; "
                return values.joinToString(sep)
            }

            if (pVals.isNotEmpty() && meta.partNumberField != null) {
                val key = "Field${meta.partNumberField.id}"
                fieldMap[key] = joinForField(meta.partNumberField, pVals)
                if (meta.partNumberField.fieldTypeId == 2) numericKeys += key
            }
            if (uVals.isNotEmpty() && meta.utField != null) {
                val key = "Field${meta.utField.id}"
                fieldMap[key] = joinForField(meta.utField, uVals)
                if (meta.utField.fieldTypeId == 2) numericKeys += key
            }
            if (qVals.isNotEmpty() && meta.quantityField != null) {
                val key = "Field${meta.quantityField.id}"
                fieldMap[key] = joinForField(meta.quantityField, qVals, numericSumIfInt = true)
                if (meta.quantityField.fieldTypeId == 2) numericKeys += key
            }
            if (meta.combinedItemsField != null) {
                val formatted = nonEmptyRows.joinToString("\n") { row ->
                    listOfNotNull(
                        row.partNumber.trim().takeIf { it.isNotEmpty() }?.let { "Артикул: $it" },
                        row.ut.trim().takeIf { it.isNotEmpty() }?.let { "УТ: $it" },
                        row.quantity.trim().takeIf { it.isNotEmpty() }?.let { "Кол-во: $it" }
                    ).joinToString(" | ")
                }
                if (formatted.isNotEmpty()) {
                    fieldMap["Field${meta.combinedItemsField.id}"] = formatted
                }
            }

            val partsLines = nonEmptyRows.mapIndexed { idx, row ->
                val segs = listOfNotNull(
                    row.partNumber.trim().takeIf { it.isNotEmpty() }?.let { "Парт-номер: $it" },
                    row.ut.trim().takeIf { it.isNotEmpty() }?.let { "УТ: $it" },
                    row.quantity.trim().takeIf { it.isNotEmpty() }?.let { "Кол-во: $it" }
                )
                "${idx + 1}. ${segs.joinToString(", ")}"
            }
            val partsSummary = "Товары заявки:\n${partsLines.joinToString("\n")}"
            humanLines += partsSummary
            if (meta.partNumberField == null || meta.utField == null || meta.quantityField == null) {
                commentLines += partsSummary
            }
        }

        if (includeWarehouse && warehouseOption != null) {
            val whSummary = "Склад (Инженер ОТС): ${warehouseOption.name}"
            humanLines += whSummary
            val wField = meta.warehouseField
            if (wField != null) {
                val key = "Field${wField.id}"
                if (warehouseOption.id > 0) {
                    fieldMap[key] = warehouseOption.id.toString()
                    numericKeys += key
                } else {
                    fieldMap[key] = warehouseOption.name
                }
                nameFallbacks[key] = warehouseOption.name
            } else {
                commentLines += whSummary
            }
        }

        return CustomFieldsPayloadResult(
            fieldValues = fieldMap,
            comboNameFallbacks = nameFallbacks,
            numericFieldKeys = numericKeys,
            fallbackCommentLines = commentLines,
            humanFallbackLines = humanLines
        )
    }

    private fun splitMultiLineOrSemicolon(raw: String): List<String> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val sep = if (trimmed.contains('\n')) '\n' else ';'
        return trimmed.split(sep).map { it.trim() }
    }

    private fun decodeBasicXml(raw: String): String {
        return raw
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
    }

    private fun JsonObject.stringIgnoreCase(key: String): String? {
        val el = this[key] ?: entries.firstOrNull { it.key.equals(key, ignoreCase = true) }?.value
        val prim = el as? JsonPrimitive ?: return null
        if (prim is JsonNull) return null
        return prim.content
    }

    private fun JsonObject.intIgnoreCase(key: String): Int? {
        val el = this[key] ?: entries.firstOrNull { it.key.equals(key, ignoreCase = true) }?.value
        val prim = el as? JsonPrimitive ?: return null
        if (prim is JsonNull) return null
        return prim.intOrNull ?: prim.content.trim().toIntOrNull()
    }

    private fun JsonObject.boolIgnoreCase(key: String): Boolean? {
        val el = this[key] ?: entries.firstOrNull { it.key.equals(key, ignoreCase = true) }?.value
        val prim = el as? JsonPrimitive ?: return null
        if (prim is JsonNull) return null
        return prim.content.trim().lowercase().toBooleanStrictOrNull()
    }

    private fun JsonObject.objIgnoreCase(key: String): JsonObject? {
        val el = this[key] ?: entries.firstOrNull { it.key.equals(key, ignoreCase = true) }?.value
        return el as? JsonObject
    }

    private fun JsonObject.arrayIgnoreCase(key: String): JsonArray? {
        val el = this[key] ?: entries.firstOrNull { it.key.equals(key, ignoreCase = true) }?.value
        return el as? JsonArray
    }
}
