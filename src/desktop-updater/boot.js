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

/*global require*/

// Loads the updater page (../desktop-updater.html) with the strings of the language of Phoenix. The shell
// gives the language in the url, as this page has no access to the preferences of the editor.
(function () {
    const locale = new URLSearchParams(window.location.search).get("locale");
    require.config({
        baseUrl: ".",
        paths: {
            "i18n": "thirdparty/i18n/i18n"
        },
        locale: locale || window.navigator.language,
        waitSeconds: 60
    });
    require(["desktop-updater/updater"], function (updater) {
        updater.init();
    });
}());
