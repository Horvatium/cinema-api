// Preveri, ali so zahtevani sedeži veljavni za dano dvorano: seznam mora biti
// neprazen, brez ponovitev, vsi sedeži pa morajo obstajati v dvorani predstave.
// Brez tega bi odjemalec lahko rezerviral sedež iz druge dvorane ali isti
// sedež navedel dvakrat in ga plačal dvojno. Vrne sporočilo o napaki ali null.
const preveriSedeze = async (connection, roomId, seatIds) => {
    if (!Array.isArray(seatIds) || seatIds.length === 0) {
        return 'Izberite vsaj en sedež.';
    }
    if (new Set(seatIds.map(Number)).size !== seatIds.length) {
        return 'Isti sedež je izbran večkrat.';
    }

    const [seats] = await connection.query('SELECT id FROM seats WHERE room_id = ? AND id IN (?)', [
        roomId,
        seatIds,
    ]);
    if (seats.length !== seatIds.length) {
        return 'Izbrani sedeži ne pripadajo dvorani te predstave.';
    }

    return null;
};

// Ob menjavi dvorane prenese rezervacije predstave na sedeže z isto oznako
// (vrsta in številka) v novi dvorani: potrjene in tiste v teku plačila. Vrne
// oznake sedežev, ki jih v novi dvorani ni; v tem primeru ne prenese ničesar.
// Klicatelj mora imeti odprto transakcijo in zaklenjeno vrstico predstave.
const prenesiSedeze = async (connection, screeningId, novaDvorana) => {
    // Potekla zadržanja se ne prenesejo. Izbrisati jih moramo, ker bi zapoznelo
    // plačilo sicer potrdilo sedeže stare dvorane; tako pa se denar vrne
    // (izid 'vrnjeno' v potrditev.js).
    await connection.query(
        `DELETE FROM reservations
         WHERE screening_id = ? AND status = 'pending' AND expires_at < NOW()`,
        [screeningId]
    );

    const [manjkajoci] = await connection.query(
        `SELECT DISTINCT stari.row_label, stari.seat_number
         FROM reservations
         JOIN reservation_seats ON reservation_seats.reservation_id = reservations.id
         JOIN seats stari ON stari.id = reservation_seats.seat_id
         LEFT JOIN seats novi
             ON novi.room_id = ?
             AND novi.row_label = stari.row_label
             AND novi.seat_number = stari.seat_number
         WHERE reservations.screening_id = ?
           AND reservations.status IN ('confirmed', 'pending')
           AND novi.id IS NULL
         ORDER BY stari.row_label, stari.seat_number`,
        [novaDvorana, screeningId]
    );
    if (manjkajoci.length > 0) {
        return manjkajoci.map((s) => `${s.row_label}${s.seat_number}`);
    }

    await connection.query(
        `UPDATE reservation_seats
         JOIN reservations ON reservations.id = reservation_seats.reservation_id
         JOIN seats stari ON stari.id = reservation_seats.seat_id
         JOIN seats novi
             ON novi.room_id = ?
             AND novi.row_label = stari.row_label
             AND novi.seat_number = stari.seat_number
         SET reservation_seats.seat_id = novi.id
         WHERE reservations.screening_id = ?
           AND reservations.status IN ('confirmed', 'pending')`,
        [novaDvorana, screeningId]
    );
    return [];
};

module.exports = { preveriSedeze, prenesiSedeze };
