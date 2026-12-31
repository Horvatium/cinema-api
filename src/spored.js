// Samodejno podaljševanje sporeda. Produkcijska stran je portfolio, zato mora
// imeti predstave za naslednji teden, tudi če jih nihče ne dodaja ročno. Termin
// (dvorana, dan v tednu in ura) se nadaljuje s kopijo svoje najnovejše že začete
// predstave. Če je ta odpovedana, je termin ukinjen, dokler skrbnik vanj ne doda
// nove predstave. Zažene jo server.js, če je AUTO_SPORED=1.
const db = require('./db');
const logger = require('./logger');
const { stenskiCasZdaj } = require('./time');

const TEDEN_MS = 7 * 24 * 60 * 60 * 1000;
const ZAKLEP = 'kinoplex_spored';

// Prvi termin v prihodnosti, ki je za cel večkratnik tedna za izvirnim. Časi so
// stenski časi, zapisani kot UTC, zato premik ure poleti in pozimi ne vpliva.
const naslednjiTermin = (zacetek, zdaj) => {
    const tednov = Math.floor((zdaj - zacetek) / TEDEN_MS) + 1;
    return new Date(zacetek.getTime() + tednov * TEDEN_MS);
};

// Ustvari manjkajoče predstave in vrne njihovo število. Obstoječih predstav in
// rezervacij ne spreminja. Ponovni zagon ne ustvari dvojnikov.
const podaljsajSpored = async () => {
    const connection = await db.getConnection();
    let zaklenjeno = false;

    try {
        // Med objavo nove različice kratek čas tečeta dve instanci strežnika;
        // zaklep prepreči, da bi obe hkrati ustvarili iste predstave
        const [[{ zaklep }]] = await connection.query('SELECT GET_LOCK(?, 10) AS zaklep', [ZAKLEP]);
        zaklenjeno = zaklep === 1;
        if (!zaklenjeno) {
            logger.warn('Podaljševanje sporeda že teče drugje, ta zagon je preskočen');
            return 0;
        }

        const zdaj = stenskiCasZdaj();

        // Najnovejše najprej in tudi neaktivne: o terminu odloča samo njegova
        // zadnja predstava, torej tudi, ali jo je skrbnik odpovedal. Ob istem
        // začetku ima prednost aktivna: skrbnik jo je lahko prestavil drugam in
        // nazaj, prestavitev pa pusti na terminu neaktivno (routes/screenings.js)
        const [pretekle] = await connection.query(
            `SELECT film_id, room_id, start_time, end_time, price, active
             FROM screenings
             WHERE start_time <= ?
             ORDER BY start_time DESC, active DESC, id DESC`,
            [zdaj]
        );

        // Tudi neaktivne: če je skrbnik prihodnjo predstavo na tem terminu
        // odpovedal, je ne smemo ustvariti znova
        const [zasedeni] = await connection.query(
            'SELECT room_id, start_time, end_time, active FROM screenings WHERE end_time > ?',
            [zdaj]
        );

        const nove = [];
        const obdelaniTermini = new Set();
        for (const p of pretekle) {
            const zacetek = naslednjiTermin(p.start_time, zdaj);

            // Predstave istega termina imajo isti naslednji začetek
            const termin = `${p.room_id}|${zacetek.getTime()}`;
            if (obdelaniTermini.has(termin)) continue;
            obdelaniTermini.add(termin);
            if (!p.active) continue;

            const konec = new Date(zacetek.getTime() + (p.end_time - p.start_time));

            const zasedeno = zasedeni.some(
                (z) =>
                    z.room_id === p.room_id &&
                    (z.start_time.getTime() === zacetek.getTime() ||
                        (z.active && z.start_time < konec && z.end_time > zacetek))
            );
            if (zasedeno) continue;

            nove.push([p.film_id, p.room_id, zacetek, konec, p.price, 1]);
            // Nova predstava zasede termin tudi za preostale v tem zagonu
            zasedeni.push({ room_id: p.room_id, start_time: zacetek, end_time: konec, active: 1 });
        }

        if (nove.length > 0) {
            await connection.query(
                'INSERT INTO screenings (film_id, room_id, start_time, end_time, price, active) VALUES ?',
                [nove]
            );
        }

        logger.info({ ustvarjenih: nove.length }, 'Spored podaljšan');
        return nove.length;
    } finally {
        // Zaklep je vezan na povezavo, ta pa se vrne v bazen in ostane odprta
        try {
            if (zaklenjeno) await connection.query('SELECT RELEASE_LOCK(?)', [ZAKLEP]);
            connection.release();
        } catch (err) {
            logger.warn({ err }, 'Zaklepa sporeda ni bilo mogoče sprostiti');
            // Zaprta povezava sprosti zaklep sama
            connection.destroy();
        }
    }
};

module.exports = { podaljsajSpored };
