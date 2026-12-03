/*
 * GNU AGPL-3.0 License
 *
 * Copyright (c) 2021 - present core.ai . All rights reserved.
 *
 * This program is free software: you can redistribute it and/or modify it
 * under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License
 * for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see https://opensource.org/licenses/AGPL-3.0.
 *
 */

/*global WorkerComm, HTMLLanguageService*/

(function () {
    let htmlValidator = HTMLLanguageService.createHTMLValidator({
        extends: ["html-validate:standard"]
    });
    WorkerComm.triggerPeer("html_lint_extension_Loaded", {});

    let isUsingCustomConfig = false, currentConfigID;

    const DOCTYPE_WITH_SPACE = new RegExp("^(<!doctype)\\s$", "i");
    const TRAILING_LINE_BREAKS = new RegExp("[\\r\\n]+$");

    function setupValidator(config, configID) {
        try{
            if(!config && isUsingCustomConfig) {
                // reset the config
                htmlValidator = HTMLLanguageService.createHTMLValidator({
                    extends: ["html-validate:standard"]
                });
                isUsingCustomConfig = false;
                currentConfigID = null;
            } else if(config && currentConfigID !== configID) {
                htmlValidator = HTMLLanguageService.createHTMLValidator(config);
                isUsingCustomConfig = true;
                currentConfigID = configID;
            }
            return null;
        } catch (e) {
            return e.message;
        }
    }

    /**
     * Some rules also count the line break at the end, and the doctype rule counts the space after the word.
     * We drop those so that the underline doesn't run past the word or onto the next line.
     */
    function _getEndOffset(text, message) {
        const start = message.offset;
        const errorText = text.slice(start, start + (message.size || 0))
            .replace(DOCTYPE_WITH_SPACE, "$1")
            .replace(TRAILING_LINE_BREAKS, "");
        return start + errorText.length;
    }

    async function htmlLint(params) {
        let errorMessage = setupValidator(params.config, params.configID);
        if(errorMessage) {
            return [{
                start: 0,
                end: 0,
                severity: 2, // 1 warning and 2 is error
                message: "Invalid config file `.htmlvalidate.json`"+ errorMessage,
                ruleId: "INVALID_CONFIG"
            }];
        }
        const validatorResult = await htmlValidator.validateString(params.text, params.filePath);
        if(!validatorResult || !validatorResult.results || !validatorResult.results.length){
            return [];
        }
        const errors = [];
        for(let result of validatorResult.results){
            if(result.messages && result.messages.length) {
                for(let message of result.messages){
                    errors.push({
                        // The starting position of the error (0-based line and column index)
                        startPos: {line: (message.line || 1) - 1, ch: (message.column || 1) - 1},
                        // The length (in characters) of the error from the starting position. this is an offset
                        // than can span multiple lines.
                        highlightOffset: (message.size || 1),
                        start: message.offset,
                        end: _getEndOffset(params.text, message),
                        severity: message.severity,
                        message: message.message,
                        ruleId: message.ruleId,
                        ruleUrl: message.ruleUrl // this is a doc link for the ruleId config, not good to show
                        // to a user who doesnt know about html validator config is.
                    });
                }
            }
        }
        return errors;
    }

    async function updateHTMLLintConfig(params) {
        if(params.config){
            console.error("HTML Lint worker updateHTMLLintConfig received null config", params);
            return;
        }
        htmlValidator = HTMLLanguageService.createHTMLValidator(params.config);
    }

    WorkerComm.setExecHandler("htmlLint", htmlLint);
    WorkerComm.setExecHandler("updateHTMLLintConfig", updateHTMLLintConfig);
}());
