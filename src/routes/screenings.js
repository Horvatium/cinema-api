const express = require('express');
const router = express.Router();
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const db = require('../db');
const auth = require('../middleware/auth');
const samoSkrbnik = require('../middleware/admin');
const { validiraj, sheme } = require('../validacija');
const { stenskiCasZdaj } = require('../time');
const { prenesiSedeze } = require('../seats');
const { sendScreeningDeleted, sendScreeningMoved } = require('../email');
const { sendPushNotification } = require('../push');
const logger = require('../logger');

// Poišče Stripovo namero plačila za dano rezervacijo prek metapodatkov
// (payments.js ob ustvarjanju namere zapiše reservation_id v metadata) in ji
// sproži polno vračilo. V bazi ne hranimo neposredne povezave rezervacija →
// namera plačila, zato jo poiščemo tu — deluje tudi za rezervacije, potrjene
// pred tem popravkom. Vrne true/false, da lahko obvestilo stranki pove
// resnico o dejanskem izidu, ne splošne trditve.
const refundReservation = async (reservationId) => {
    try {
        const found = await stripe.paymentIntents.search({
            query: `metadata['reservation_id']:'${reservationId}'`,
        });
        const paymentIntent = found.data[0];
        if (!paymentIntent) {
            logger.warn(
                { reservationId },
                'Vračilo: namere plačila za rezervacijo ni mogoče najti'
            );
            return false;
        }
        await stripe.refunds.create({ payment_intent: paymentIntent.id });
        return true;
    } catch (err) {
        logger.error({ err, reservationId }, 'Vračilo za rezervacijo ni uspelo');
        return false;
    }
};

// Pridobi vse predstave
router.get('/', async (req, res) => {
    try {
        const [screenings] = await db.query(
            `
            SELECT 
                screenings.id,
                screenings.film_id,
                screenings.room_id,
                screenings.start_time,
                screenings.end_time,
                screenings.price,
                films.title AS film_title,
                films.title_sl AS film_title_sl,
                films.genre,
                films.synopsis,
                films.duration_minutes,
                films.age_rating,
                films.poster_url,
                films.backdrop_url,
                films.director,
                films.release_year,
                films.imdb_url,
                films.trailer_url,
                films.cast_members,
                rooms.name AS room_name,
                rooms.capacity
            FROM screenings
            JOIN films ON screenings.film_id = films.id
            JOIN rooms ON screenings.room_id = rooms.id
            WHERE screenings.active = 1 AND screenings.start_time > ?
            ORDER BY screenings.start_time ASC
        `,
            [stenskiCasZdaj()]
        );
        res.json(screenings);
    } catch (err) {
        req.log.error(err);
        res.status(500).json({ message: 'Napaka na strežniku.' });
    }
});

// PRIDOBI ENO PREDSTAVO Z RAZPOLOŽLJIVIMI SEDEŽI
router.get('/:id/seats', async (req, res) => {
    try {
        const [screening] = await db.query('SELECT * FROM screenings WHERE id = ? AND active = 1', [
            req.params.id,
        ]);
        if (screening.length === 0) {
            return res.status(404).json({ message: 'Predstava ni najdena.' });
        }

        // Pridobi vse sedeže za dvorano te predstave
        // in označi, kateri so že rezervirani
        const [seats] = await db.query(
            `
    SELECT 
        seats.id,
        seats.row_label,
        seats.seat_number,
        CASE 
            WHEN EXISTS (
                SELECT 1
                FROM reservation_seats
                JOIN reservations 
                    ON reservation_seats.reservation_id = reservations.id
                WHERE reservation_seats.seat_id = seats.id
                    AND reservations.screening_id = ?
                    AND (reservations.status = 'confirmed'
                    OR (reservations.status = 'pending' AND reservations.expires_at > NOW()))
            ) THEN 'taken'
            ELSE 'available'
        END AS status
    FROM seats
    WHERE seats.room_id = (
        SELECT room_id FROM screenings WHERE id = ?
    )
    ORDER BY seats.row_label, seats.seat_number
`,
            [req.params.id, req.params.id]
        );

        res.json(seats);
    } catch (err) {
        req.log.error(err);
        res.status(500).json({ message: 'Napaka na strežniku.' });
    }
});

// DODAJ PREDSTAVO (samo admin)
router.post('/', auth, samoSkrbnik, validiraj(sheme.predstava), async (req, res) => {
    const { film_id, room_id, start_time, end_time, price } = req.body;

    try {
        // Preveri ali obstajajo neskladja v urniku za isto dvorano
        const [conflicts] = await db.query(
            `
            SELECT id FROM screenings 
            WHERE room_id = ? AND active = 1
            AND id != COALESCE(?, 0)
            AND (
                (start_time < ? AND end_time > ?)
            )
        `,
            [room_id, null, end_time, start_time]
        );

        if (conflicts.length > 0) {
            return res.status(409).json({ message: 'Ta dvorana je v tem času že rezervirana.' });
        }

        const [result] = await db.query(
            'INSERT INTO screenings (film_id, room_id, start_time, end_time, price) VALUES (?, ?, ?, ?, ?)',
            [film_id, room_id, start_time, end_time, price]
        );
        res.status(201).json({ message: 'Predstava dodana uspešno!', id: result.insertId });
    } catch (err) {
        req.log.error(err);
        res.status(500).json({ message: 'Napaka na strežniku.' });
    }
});

const predstavaZaObvestilo = async (connection, id) => {
    const [[predstava]] = await connection.query(
        `SELECT screenings.*, films.title AS film_title, rooms.name AS room_name
         FROM screenings
         JOIN films ON screenings.film_id = films.id
         JOIN rooms ON screenings.room_id = rooms.id
         WHERE screenings.id = ?`,
        [id]
    );
    return predstava;
};

const jePrestavljena = (prej, zdaj) =>
    zdaj.room_id !== prej.room_id || zdaj.start_time.getTime() !== prej.start_time.getTime();

// Prestavitev pomeni konec starega termina (dvorana, dan v tednu in ura). Na njem
// ostane neaktivna predstava, zato ga src/spored.js ne nadaljuje. To ni odpoved:
// vrstica nima rezervacij, nikogar ne obvesti in je noben seznam ne vrne.
const ukiniStariTermin = (connection, prej) =>
    connection.query(
        'INSERT INTO screenings (film_id, room_id, start_time, end_time, price, active) VALUES (?, ?, ?, ?, ?, 0)',
        [prej.film_id, prej.room_id, prej.start_time, prej.end_time, prej.price]
    );

// Kupci s potrjeno rezervacijo in njihovi sedeži; vsak samo enkrat, tudi če ima
// več rezervacij
const kupciPredstave = async (connection, id) => {
    const [kupci] = await connection.query(
        `SELECT users.id, users.first_name, users.email, users.push_token,
                GROUP_CONCAT(
                    CONCAT(seats.row_label, seats.seat_number)
                    ORDER BY seats.row_label, seats.seat_number
                    SEPARATOR ', '
                ) AS sedezi
         FROM reservations
         JOIN users ON reservations.user_id = users.id
         LEFT JOIN reservation_seats ON reservation_seats.reservation_id = reservations.id
         LEFT JOIN seats ON seats.id = reservation_seats.seat_id
         WHERE reservations.screening_id = ? AND reservations.status = 'confirmed'
         GROUP BY users.id`,
        [id]
    );
    return kupci;
};

// Kot pri odpovedi se na pošiljanje ne čaka; napake zabeležita email.js in push.js
const obvestiOPrestavitvi = (kupci, prej, zdaj) => {
    const zacetek = new Date(zdaj.start_time).toLocaleString('sl-SI', {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'UTC',
    });

    for (const kupec of kupci) {
        sendScreeningMoved(
            { first_name: kupec.first_name, email: kupec.email },
            zdaj.film_title,
            prej,
            zdaj,
            kupec.sedezi
        );
        if (kupec.push_token) {
            sendPushNotification(
                kupec.push_token,
                '📅 Predstava je prestavljena',
                `${zdaj.film_title}: nov termin je ${zacetek}, ${zdaj.room_name}.`,
                { type: 'screening_moved' }
            );
        }
    }
};

// UREDI PREDSTAVO (samo admin)
router.put('/:id', auth, samoSkrbnik, validiraj(sheme.predstavaPopravek), async (req, res) => {
    const { film_id, room_id, start_time, end_time, price } = req.body;

    // Prestavitev, prenos sedežev in ukinitev starega termina se shranijo skupaj
    // ali pa sploh ne
    const connection = await db.getConnection();

    try {
        await connection.beginTransaction();

        // Preveri ali predstava obstaja
        const [existing] = await connection.query(
            'SELECT * FROM screenings WHERE id = ? AND active = 1 FOR UPDATE',
            [req.params.id]
        );
        if (existing.length === 0) {
            await connection.rollback();
            return res.status(404).json({ message: 'Predstava ni najdena.' });
        }

        // Preveri morebitne konflikte, razen trenutne predstave
        if (room_id && start_time && end_time) {
            const [conflicts] = await connection.query(
                `
                SELECT id FROM screenings
                WHERE room_id = ? AND active = 1
                AND id != ?
                AND (start_time < ? AND end_time > ?)
            `,
                [room_id, req.params.id, end_time, start_time]
            );

            if (conflicts.length > 0) {
                await connection.rollback();
                return res.status(409).json({
                    message: 'Ta dvorana je v tem času že rezervirana.',
                });
            }
        }

        const prej = await predstavaZaObvestilo(connection, req.params.id);

        // Preveri, koliko rezervacij obstaja za to predstavo
        const [reservations] = await connection.query(
            `
            SELECT COUNT(*) as count FROM reservations
            WHERE screening_id = ? AND status = 'confirmed'
        `,
            [req.params.id]
        );

        await connection.query(
            `UPDATE screenings SET
                film_id = COALESCE(?, film_id),
                room_id = COALESCE(?, room_id),
                start_time = COALESCE(?, start_time),
                end_time = COALESCE(?, end_time),
                price = COALESCE(?, price)
             WHERE id = ?`,
            [film_id, room_id, start_time, end_time, price, req.params.id]
        );

        const zdaj = await predstavaZaObvestilo(connection, req.params.id);

        if (zdaj.room_id !== prej.room_id) {
            const manjkajoci = await prenesiSedeze(connection, req.params.id, zdaj.room_id);
            if (manjkajoci.length > 0) {
                await connection.rollback();
                return res.status(409).json({
                    message:
                        `Menjava dvorane ni mogoča. V novi dvorani (${zdaj.room_name}) ` +
                        `manjkajo rezervirani sedeži: ${manjkajoci.join(', ')}.`,
                });
            }
        }

        const prestavljena = jePrestavljena(prej, zdaj);
        const kupci = prestavljena ? await kupciPredstave(connection, req.params.id) : [];
        if (prestavljena) await ukiniStariTermin(connection, prej);

        await connection.commit();

        // Šele po potrditvi transakcije, da obvestilo ne napove neshranjene spremembe
        obvestiOPrestavitvi(kupci, prej, zdaj);

        res.json({
            message: 'Predstava uspešno posodobljena!',
            affectedReservations: reservations[0].count,
        });
    } catch (err) {
        await connection.rollback();
        req.log.error(err);
        res.status(500).json({ message: 'Napaka na strežniku.' });
    } finally {
        connection.release();
    }
});

// ZBRIŠI PREDSTAVO (samo skrbniki)
router.delete('/:id', auth, samoSkrbnik, async (req, res) => {
    try {
        // Pred brisanjem pridobi podrobnosti predstave in vse prizadete uporabnike
        const [affected] = await db.query(
            `
            SELECT
                reservations.id AS reservation_id,
                reservations.total_price,
                users.first_name, users.email,
                users.push_token,
                films.title AS film_title,
                screenings.start_time,
                rooms.name AS room_name
            FROM reservations
            JOIN users ON reservations.user_id = users.id
            JOIN screenings ON reservations.screening_id = screenings.id
            JOIN films ON screenings.film_id = films.id
            JOIN rooms ON screenings.room_id = rooms.id
            WHERE reservations.screening_id = ?
            AND reservations.status = 'confirmed'
        `,
            [req.params.id]
        );

        const [result] = await db.query(
            'UPDATE screenings SET active = 0 WHERE id = ? AND active = 1',
            [req.params.id]
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: 'Predstava ni najdena.' });
        }

        // Rezervacije ostanejo v bazi, a se označijo za preklicane
        await db.query(
            "UPDATE reservations SET status = 'canceled' WHERE screening_id = ? AND status != 'canceled'",
            [req.params.id]
        );

        // Za vsako plačano rezervacijo najprej poskusi vračilo denarja, šele
        // nato pošlji e-pošto — obvestilo mora povedati dejanski izid
        // vračila, ne splošne trditve. Vračila se izvedejo vzporedno; napaka
        // pri enem vračilu ne sme preprečiti obveščanja ostalih (glej
        // refundReservation zgoraj).
        let refundCount = 0;

        await Promise.all(
            affected.map(async (d) => {
                const refunded = await refundReservation(d.reservation_id);
                if (refunded) refundCount++;

                // Pošlji e-pošto s pravim izidom vračila
                sendScreeningDeleted(
                    { first_name: d.first_name, email: d.email },
                    d.film_title,
                    { start_time: d.start_time, room_name: d.room_name },
                    { refunded, total_price: d.total_price }
                );
                // Pošlji potisno obvestilo, če imajo žeton
                if (d.push_token) {
                    sendPushNotification(
                        d.push_token,
                        '⚠️ Predvajanje odpovedano',
                        `${d.film_title} dne ${new Date(d.start_time).toLocaleDateString('sl-SI', {
                            weekday: 'short',
                            month: 'short',
                            day: 'numeric',
                        })} je bilo odpovedano.`,
                        { type: 'screening_cancelled' }
                    );
                }
            })
        );

        res.json({
            message:
                `Predstava izbrisana. ${affected.length} uporabnik(ov) obveščenih, ` +
                `${refundCount} vračil(a) izvedenih.`,
        });
    } catch (err) {
        req.log.error(err);
        res.status(500).json({ message: 'Napaka na strežniku.' });
    }
});

module.exports = router;
